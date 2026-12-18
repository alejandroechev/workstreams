import { describe, expect, it } from "vitest";
import { PauseGate, gatedSleep } from "../pacing";
import { InterruptRouter } from "../router";
import { READ_DRAIN_MS, STOP_SETTLE_MS, ToolHost, type PairUiEvent, type SpeechPort, type UiPort, type WorkspaceIo } from "../tool-host";
import { readingTimeMs } from "../sentences";
import type { CommitOutcome, PairCommandResult, PairFile, PairSettings, PairStatus, TranscriptRole } from "../types";
import { HostileGate, ManualClock } from "./fake-clock";

const ws = "/work/space";
const at = (rel: string) => `${ws}/${rel}`;

class RecordingUi implements UiPort {
  messages: PairUiEvent[] = [];
  statuses: PairStatus[] = [];
  transcriptLog: Array<{ role: TranscriptRole; text: string }> = [];
  broadcast(msg: PairUiEvent) {
    this.messages.push(msg);
  }
  setStatus(s: PairStatus) {
    this.statuses.push(s);
  }
  transcript(role: TranscriptRole, text: string) {
    this.transcriptLog.push({ role, text });
  }
  filesChanged() {}
  of<T extends PairUiEvent["type"]>(type: T): Extract<PairUiEvent, { type: T }>[] {
    return this.messages.filter((m) => m.type === type) as Extract<PairUiEvent, { type: T }>[];
  }
}

/** The workspace in memory; `sleep` commands run until killed. */
/** A content "hash" good enough for the in-memory workspace. */
const hashOf = (c: string) => `h${c.length}:${c}`;

class MemIo implements WorkspaceIo {
  files = new Map<string, string>();
  cancelled = new Set<string>();
  async readFile(abs: string): Promise<PairFile | null> {
    const content = this.files.get(abs);
    return content === undefined ? null : { content, hash: hashOf(content) };
  }
  async commit(abs: string, content: string, expectedHash: string | null, opId: string): Promise<CommitOutcome> {
    if (this.cancelled.has(opId)) return "cancelled";
    const now = this.files.get(abs);
    if (expectedHash === null ? now !== undefined : now === undefined || hashOf(now) !== expectedHash) return "conflict";
    this.files.set(abs, content);
    return "committed";
  }
  async cancel(opId: string) {
    this.cancelled.add(opId);
  }
  /** A file, or every file under a folder; null when there is nothing there. */
  async deletePath(abs: string): Promise<{ removed: Array<{ path: string; content: string | null }>; dir: boolean } | null> {
    const rel = (k: string) => k.slice(ws.length + 1);
    if (this.files.has(abs)) {
      const content = this.files.get(abs)!;
      this.files.delete(abs);
      return { removed: [{ path: rel(abs), content }], dir: false };
    }
    const under = [...this.files.keys()].filter((k) => k.startsWith(`${abs}/`));
    if (under.length === 0) return null;
    const removed = under.map((k) => ({ path: rel(k), content: this.files.get(k)! }));
    for (const k of under) this.files.delete(k);
    return { removed, dir: true };
  }
  ran: string[] = [];
  async snapshot(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [abs, content] of this.files) out[abs.slice(ws.length + 1)] = hashOf(content);
    return out;
  }
  runCommand(command: string, signal: AbortSignal, onData: (d: string) => void, _timeoutMs = 0): Promise<PairCommandResult> {
    this.ran.push(command);
    // A test runner that writes a snapshot file as a side effect.
    if (command === "npm run gen") {
      this.files.set(at("gen/out.json"), "{}");
      this.files.set(at("a.js"), "changed");
      this.files.delete(at("old.txt"));
    }
    // git mv: the file moves, content unchanged.
    const mv = /^git mv (\S+) (\S+)$/.exec(command);
    if (mv) {
      this.files.set(at(mv[2]!), this.files.get(at(mv[1]!)) ?? "");
      this.files.delete(at(mv[1]!));
    }
    if (command.startsWith("sleep")) {
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ code: null, output: "", timedOut: false, killed: true }), { once: true }));
    }
    const echo = /echo (\S+)/.exec(command)?.[1] ?? "";
    const code = Number(/exit (\d+)/.exec(command)?.[1] ?? 0);
    if (echo) onData(`${echo}\n`);
    return Promise.resolve({ code, output: echo ? `${echo}\n` : "", timedOut: false, killed: false });
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(opts: { muted?: boolean; speed?: number; files?: Record<string, string>; gate?: PauseGate } = {}) {
  const clock = new ManualClock();
  const gate = opts.gate ?? new PauseGate();
  const ui = new RecordingUi();
  const io = new MemIo();
  for (const [k, v] of Object.entries(opts.files ?? {})) io.files.set(at(k), v);
  const sent: string[] = [];
  const router = new InterruptRouter({ sendPrompt: (t) => sent.push(t) });
  const settings: PairSettings = { speed: opts.speed ?? 10, muted: opts.muted ?? true };
  const spoken: string[] = [];
  const pendingSpeech: Array<() => void> = [];
  const speech: SpeechPort = {
    async speak(text, signal) {
      if (!text.trim()) return;
      if (settings.muted) return gatedSleep(clock, gate, readingTimeMs(text), signal);
      spoken.push(text);
      await new Promise<void>((resolve) => {
        pendingSpeech.push(resolve);
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
  const host = new ToolHost({ workspace: ws, clock, gate, router, speech, ui, io, settings: () => settings, rng: () => 0.5 });
  router.turnStarted();
  /** Advance virtual time until the promise settles. */
  async function run<T>(p: Promise<T>, stepMs = 50, max = 2000): Promise<T> {
    let done = false;
    let value!: T;
    p.then((v) => {
      done = true;
      value = v;
    });
    for (let i = 0; i < max && !done; i++) {
      await settle();
      await clock.advance(stepMs);
    }
    await settle();
    if (!done) throw new Error("tool did not finish");
    return value;
  }
  return { clock, gate, ui, io, router, sent, settings, spoken, pendingSpeech, host, run };
}

describe("ToolHost.typeCode", () => {
  it("types gradually, then writes the file", async () => {
    const t = setup();
    const result = await t.run(t.host.typeCode({ path: "src/a.js", code: "const a = 1;\n", explanation: "Defining a." }));
    expect(result).toBe("typed 13 chars into src/a.js");
    expect(t.io.files.get(at("src/a.js"))).toBe("const a = 1;\n");
    const inserts = t.ui.of("editor_insert");
    expect(inserts.length).toBeGreaterThan(5);
    expect(inserts.map((m) => m.text).join("")).toBe("const a = 1;\n");
    expect(t.ui.of("editor_saved")[0]?.content).toBe("const a = 1;\n");
    expect(t.ui.transcriptLog).toContainEqual({ role: "agent", text: "Defining a." });
  });

  it("append mode adds to the existing content", async () => {
        const t = setup({ speed: 0, files: { "a.js": "line1\n" } });
    await t.run(t.host.typeCode({ path: "a.js", code: "line2\n", explanation: "", mode: "append" }));
    expect(t.io.files.get(at("a.js"))).toBe("line1\nline2\n");
    expect(t.ui.of("editor_insert")[0]).toMatchObject({ at: 6, text: "line2\n" });
  });

  it("interruption mid-typing stops and saves the part typed so far, telling the agent what remains", async () => {
    const t = setup();
    const code = "abcdefghij".repeat(20);
    const p = t.host.typeCode({ path: "a.js", code, explanation: "Typing the alphabet." });
    await settle();
    await t.clock.advance(1000);
    await settle();
    expect(t.router.state).toBe("tool");
    expect(t.ui.of("editor_insert").length).toBeGreaterThan(3);
    expect(t.router.onUtterance("why so many letters?")).toBe("interrupted");
    const result = await t.run(p);
    const typed = t.ui.of("editor_insert").map((m) => m.text).join("");
    expect(typed.length).toBeGreaterThan(0);
    expect(typed.length).toBeLessThan(code.length);
    expect(result).toMatch(/^INTERRUPTED by the navigator\. Their words: "why so many letters\?"\. The edit to a\.js was PARTLY applied and saved/);
    expect(result).toContain(`${typed.length} of ${code.length} characters`);
    expect(result).toContain(`<<<REMAINING\n${code.slice(typed.length)}\nREMAINING>>>`);
    expect(result).toContain('mode "append"');
    expect(t.ui.of("editor_rollback")).toEqual([]);
    expect(t.ui.of("editor_saved").slice(-1)[0]).toMatchObject({ path: "a.js", content: typed });
    expect(t.ui.of("speech_stop").length).toBeGreaterThan(0);
    expect(t.io.files.get(at("a.js"))).toBe(typed);
    expect(t.router.state).toBe("thinking");
  });

  it("finishing an interrupted edit with append yields the full code", async () => {
    const t = setup();
    const code = "line one\nline two\nline three\n".repeat(4);
    const p = t.host.typeCode({ path: "a.js", code, explanation: "" });
    await settle();
    await t.clock.advance(800);
    await settle();
    t.router.onUtterance("hmm");
    const result = await t.run(p);
    const remaining = /<<<REMAINING\n([\s\S]*)\nREMAINING>>>/.exec(result)?.[1] ?? "";
    await t.run(t.host.typeCode({ path: "a.js", code: remaining, explanation: "", mode: "append" }));
    expect(t.io.files.get(at("a.js"))).toBe(code);
  });

  it("an interruption before anything was typed leaves the file untouched", async () => {
        const t = setup({ files: { "a.js": "ORIGINAL\n" } });
    const p = t.host.typeCode({ path: "a.js", code: "x".repeat(50), explanation: "" });
    await settle();
    t.router.onUtterance("wait");
    expect(await t.run(p)).toMatch(/The edit to a\.js was NOT applied/);
    expect(t.io.files.get(at("a.js"))).toBe("ORIGINAL\n");
  });

  it("an utterance queued while thinking cancels the tool before it starts", async () => {
    const t = setup();
    t.router.onUtterance("hold on");
    const result = await t.run(t.host.typeCode({ path: "a.js", code: "abc", explanation: "x" }));
    expect(result).toMatch(/^INTERRUPTED.*"hold on"/);
    expect(t.ui.of("editor_insert")).toEqual([]);
    expect(t.io.files.has(at("a.js"))).toBe(false);
  });

  it("rejects paths escaping the workspace", async () => {
    const t = setup();
    expect(await t.host.typeCode({ path: "../evil.js", code: "x", explanation: "" })).toMatch(/^ERROR: .*outside the workspace/);
  });

  it("Stop cancels with an ABORTED result", async () => {
    const t = setup();
    const p = t.host.typeCode({ path: "a.js", code: "y".repeat(100), explanation: "" });
    await settle();
    await t.clock.advance(500);
    t.host.cancelActive();
    expect(await t.run(p)).toMatch(/^ABORTED/);
  });
});

describe("ToolHost work files", () => {
  const work = (t: ReturnType<typeof setup>) => t.ui.of("work_files").map((m) => ({ editing: m.editing, unfinished: m.unfinished }));

  it("announces the file being typed, then clears it when saved", async () => {
    const t = setup({ speed: 40 });
    await t.run(t.host.typeCode({ path: "new.js", code: "abc", explanation: "" }));
    expect(work(t)).toEqual([
      { editing: "new.js", unfinished: [] },
      { editing: null, unfinished: [] },
    ]);
  });

  it("marks an interrupted edit unfinished until a later edit to that file completes", async () => {
    const t = setup();
    const p = t.host.typeCode({ path: "a.js", code: "x".repeat(200), explanation: "" });
    await settle();
    await t.clock.advance(800);
    await settle();
    t.router.onUtterance("wait");
    await t.run(p);
    expect(work(t).slice(-1)[0]).toEqual({ editing: null, unfinished: ["a.js"] });
    t.settings.speed = 0;
    await t.run(t.host.typeCode({ path: "b.js", code: "b", explanation: "" }));
    expect(work(t).slice(-1)[0]).toEqual({ editing: null, unfinished: ["a.js"] });
    await t.run(t.host.typeCode({ path: "a.js", code: "rest", explanation: "", mode: "append" }));
    expect(work(t).slice(-1)[0]).toEqual({ editing: null, unfinished: [] });
  });
});

describe("ToolHost.replaceCode", () => {
  it("highlights, deletes and retypes exactly one occurrence", async () => {
        const t = setup({ speed: 40, files: { "a.js": "let a = 1;\nlet b = 2;\n" } });
    const r = await t.run(t.host.replaceCode({ path: "a.js", find: "let b = 2;", replace: "const b = 3;", explanation: "Make b const." }));
    expect(r).toMatch(/^replaced 10 chars with 12 chars/);
    expect(t.io.files.get(at("a.js"))).toBe("let a = 1;\nconst b = 3;\n");
    // Only what differs is erased and typed (ADR 054): the trailing ";" stays.
    expect(t.ui.of("editor_highlight")[0]).toMatchObject({ from: 11, to: 20 });
    expect(t.ui.of("editor_delete").reduce((s, m) => s + (m.to - m.from), 0)).toBe(9);
    expect(t.ui.of("editor_insert").map((m) => m.text).join("")).toBe("const b = 3");
  });

  it("errors when find is missing or ambiguous", async () => {
        const t = setup({ files: { "a.js": "x\nx\n" } });
    expect(await t.host.replaceCode({ path: "a.js", find: "y", replace: "z", explanation: "" })).toMatch(/^ERROR: .*not found/);
    expect(await t.host.replaceCode({ path: "a.js", find: "x", replace: "z", explanation: "" })).toMatch(/^ERROR: .*2 times/);
    expect(await t.host.replaceCode({ path: "nope.js", find: "x", replace: "z", explanation: "" })).toMatch(/does not exist/);
  });

  it("interruption saves the partly applied replacement and says how to finish it", async () => {
        const t = setup({ speed: 10, files: { "a.js": "AAAA\nBBBB\nDDDD\n" } });
    const replace = "CCCCCCCCCCCCCCCCCCCC";
    const p = t.host.replaceCode({ path: "a.js", find: "BBBB", replace, explanation: "" });
    await settle();
    await t.clock.advance(2500);
    await settle();
    t.router.onUtterance("stop that");
    const result = await t.run(p);
    expect(result).toMatch(/^INTERRUPTED.*PARTLY applied and saved/);
    const region = /<<<PARTIAL\n([\s\S]*)\nPARTIAL>>>/.exec(result)?.[1] ?? "";
    const onDisk = t.io.files.get(at("a.js"));
    expect(onDisk).toBe(`AAAA\n${region}\nDDDD\n`);
    expect(onDisk).not.toBe("AAAA\nBBBB\nDDDD\n");
    expect(result).toContain(`<<<REPLACE\n${replace}\nREPLACE>>>`);
    expect(t.ui.of("editor_rollback")).toEqual([]);
    // Following the instructions finishes the edit.
    expect(await t.run(t.host.replaceCode({ path: "a.js", find: region, replace, explanation: "" }))).toMatch(/^replaced/);
    expect(t.io.files.get(at("a.js"))).toBe(`AAAA\n${replace}\nDDDD\n`);
  });

  it("Stop still rolls a replacement back", async () => {
        const t = setup({ speed: 10, files: { "a.js": "AAAA\nBBBB\n" } });
    const p = t.host.replaceCode({ path: "a.js", find: "BBBB", replace: "C".repeat(60), explanation: "" });
    await settle();
    await t.clock.advance(2500);
    await settle();
    t.host.cancelActive();
    expect(await t.run(p)).toMatch(/^ABORTED/);
    expect(t.io.files.get(at("a.js"))).toBe("AAAA\nBBBB\n");
  });
});

describe("ToolHost serialization of parallel tool calls", () => {
  it("runs parallel calls one at a time in request order", async () => {
    const t = setup({ speed: 40 });
    const a = t.host.typeCode({ path: "a.js", code: "aaaaaaaaaa", explanation: "" });
    const b = t.host.typeCode({ path: "b.js", code: "bbbbbbbbbb", explanation: "" });
    const [ra, rb] = await t.run(Promise.all([a, b]));
    expect(ra).toBe("typed 10 chars into a.js");
    expect(rb).toBe("typed 10 chars into b.js");
    const paths = t.ui.messages.filter((m) => m.type === "editor_insert" || m.type === "editor_saved").map((m) => `${m.type}:${(m as { path: string }).path}`);
    const firstB = paths.findIndex((p) => p.endsWith("b.js"));
    expect(paths.slice(0, firstB).every((p) => p.endsWith("a.js"))).toBe(true);
    expect(paths[firstB - 1]).toBe("editor_saved:a.js");
  });

  it("skips calls that were requested before an interruption", async () => {
    const t = setup({ speed: 10 });
    const a = t.host.typeCode({ path: "a.js", code: "x".repeat(100), explanation: "" });
    const b = t.host.say({ text: "Next I'll write the tests." });
    await settle();
    await t.clock.advance(600);
    await settle();
    t.router.onUtterance("wait");
    const [ra, rb] = await t.run(Promise.all([a, b]));
    expect(ra).toMatch(/^INTERRUPTED/);
    expect(rb).toMatch(/^SKIPPED: .*"wait"/);
    expect(t.ui.of("tool_result").map((m) => m.tool)).toEqual(["type_code", "say"]);
    // A call made after the interruption runs normally.
    expect(await t.run(t.host.say({ text: "Sure." }))).toBe("said");
  });

  it("Stop aborts pending parallel calls too", async () => {
    const t = setup({ speed: 10 });
    const a = t.host.typeCode({ path: "a.js", code: "x".repeat(100), explanation: "" });
    const b = t.host.runCommand({ command: "echo should-not-run", explanation: "" });
    await settle();
    await t.clock.advance(300);
    t.host.cancelActive();
    const [ra, rb] = await t.run(Promise.all([a, b]));
    expect(ra).toMatch(/^ABORTED/);
    expect(rb).toMatch(/^ABORTED/);
    expect(t.ui.of("term_start")).toEqual([]);
  });
});

describe("ToolHost.say / askNavigator / runCommand", () => {
  it("say waits for the speech to finish", async () => {
    const t = setup({ muted: false });
    let result: string | undefined;
    void t.host.say({ text: "Hello navigator." }).then((r) => (result = r));
    await settle();
    expect(t.spoken).toEqual(["Hello navigator."]);
    await t.clock.advance(1000);
    expect(result).toBeUndefined();
    t.pendingSpeech.shift()!();
    await settle();
    expect(result).toBe("said");
  });

  it("say interrupted by the navigator stops speech and reports their words", async () => {
    const t = setup({ muted: false });
    const p = t.host.say({ text: "A long explanation." });
    await settle();
    t.router.onUtterance("quick question");
    expect(await t.run(p)).toMatch(/^INTERRUPTED by the navigator while you were speaking\. Their words: "quick question"/);
    expect(t.ui.of("speech_stop").length).toBeGreaterThan(0);
  });

  it("text-only say resolves after a reading-time delay", async () => {
    const t = setup({ muted: true });
    expect(await t.run(t.host.say({ text: "one two three" }))).toBe("said");
    expect(t.clock.now()).toBeGreaterThanOrEqual(400);
  });

  it("ask_navigator returns the next utterance as the answer", async () => {
    const t = setup();
    const p = t.host.askNavigator({ question: "Tabs or spaces?" });
    await t.clock.advance(2000);
    await settle();
    expect(t.router.state).toBe("asking");
    expect(t.ui.of("waiting_for_navigator")[0]?.question).toBe("Tabs or spaces?");
    expect(t.router.onUtterance("spaces")).toBe("answered");
    expect(await p).toBe('The navigator answered: "spaces"');
  });

  it("ask_navigator: barging in during the question counts as the answer", async () => {
    const t = setup();
    const p = t.host.askNavigator({ question: "Should I add tests for every edge case now?" });
    await settle();
    t.router.onUtterance("yes");
    expect(await t.run(p)).toBe('The navigator answered: "yes"');
  });

  it("run_command returns exit code and output", async () => {
    const t = setup({ speed: 0 });
    const r = await t.run(t.host.runCommand({ command: "echo hi && exit 3", explanation: "" }), 50, 400);
    expect(t.ui.of("term_start")[0]).toMatchObject({ id: "t1", command: "echo hi && exit 3" });
    expect(t.ui.of("term_data").map((m) => m.data).join("")).toBe("hi\n");
    expect(r).toMatch(/exit code 3/);
    expect(r).toMatch(/hi/);
    expect(t.ui.of("term_exit")[0]).toMatchObject({ code: 3, killed: false });
  });

  it("run_command interrupted kills the process", async () => {
    const t = setup({ speed: 0 });
    const p = t.host.runCommand({ command: "sleep 30", explanation: "" });
    for (let i = 0; i < 40 && t.ui.of("term_start").length === 0; i++) {
      await settle();
      await t.clock.advance(50);
    }
    t.router.onUtterance("too slow");
    const r = await t.run(p, 50, 400);
    expect(r).toMatch(/^INTERRUPTED.*"too slow".*was killed/);
    expect(t.ui.of("term_exit")[0]?.killed).toBe(true);
  });
});

describe("ToolHost edge cases", () => {
  it("rejects empty say, question and command", async () => {
    const t = setup();
    expect(await t.host.say({ text: "  " })).toBe("ERROR: text is empty.");
    expect(await t.host.askNavigator({ question: "" })).toBe("ERROR: question is empty.");
    expect(await t.host.runCommand({ command: " ", explanation: "" })).toBe("ERROR: command is empty.");
    expect(await t.host.say({} as { text: string })).toBe("ERROR: text is empty.");
  });

  it("an interruption while the command's explanation is spoken means it was NOT run", async () => {
    const t = setup({ muted: false });
    const p = t.host.runCommand({ command: "echo x", explanation: "Running it." });
    await settle();
    t.router.onUtterance("wait");
    t.router.onUtterance("one more");
    expect(await t.run(p)).toMatch(/was NOT run/);
    expect(t.ui.of("term_start")).toEqual([]);
  });

  it("reports a timed-out command", async () => {
    const t = setup({ speed: 0 });
    t.io.runCommand = async () => ({ code: null, output: "", timedOut: true, killed: false });
    const r = await t.run(t.host.runCommand({ command: "slow", explanation: "" }));
    expect(r).toMatch(/TIMED OUT after 120 s/);
    expect(t.ui.transcriptLog.slice(-1)[0]!.text).toBe("■ exit ? (timed out)");
  });

  it("the command time limit comes from the settings (user-requested)", async () => {
    const t = setup({ speed: 0 });
    t.settings.commandTimeoutMs = 300_000;
    let given = 0;
    t.io.runCommand = async (_c: string, _s: AbortSignal, _d: (d: string) => void, timeoutMs = 0) => ((given = timeoutMs), { code: null, output: "", timedOut: true, killed: false });
    const r = await t.run(t.host.runCommand({ command: "slow", explanation: "" }));
    expect(given).toBe(300_000);
    expect(r).toMatch(/TIMED OUT after 300 s/);
  });

  it("a replacement whose file changed on disk during the edit is refused", async () => {
    const t = setup({ speed: 40, files: { "a.js": "let b = 2;\n" } });
    const p = t.host.replaceCode({ path: "a.js", find: "let b = 2;", replace: "let b = 3;", explanation: "" });
    await settle();
    t.io.files.set(at("a.js"), "changed\n");
    expect(await t.run(p)).toMatch(/changed on disk while you were typing.*NOT saved/s);
    expect(t.ui.of("editor_rollback").slice(-1)[0]!.content).toBe("changed\n");
  });

  it("an interruption during the highlight leaves a replacement NOT applied", async () => {
    const t = setup({ speed: 10, files: { "a.js": "AAAA\nBBBB\n" } });
    const p = t.host.replaceCode({ path: "a.js", find: "BBBB", replace: "CC", explanation: "" });
    await settle();
    t.router.onUtterance("hold on");
    expect(await t.run(p)).toMatch(/The edit to a\.js was NOT applied/);
    expect(t.io.files.get(at("a.js"))).toBe("AAAA\nBBBB\n");
  });

  it("an interruption after a replacement was fully typed says it was fully applied", async () => {
    const t = setup({ speed: 0, muted: false, files: { "a.js": "AAAA\nBBBB\n" } });
    const p = t.host.replaceCode({ path: "a.js", find: "BBBB", replace: "CC", explanation: "Explaining." });
    await settle();
    await t.clock.advance(10);
    await settle();
    expect(t.spoken).toEqual(["Explaining."]);
    t.router.onUtterance("nice");
    expect(await t.run(p)).toMatch(/fully applied and saved/);
  });

  it("an interruption after a file was fully typed says it was fully typed", async () => {
    const t = setup({ speed: 0, muted: false });
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "Explaining." });
    await settle();
    t.router.onUtterance("nice");
    expect(await t.run(p)).toMatch(/fully typed and saved/);
    expect(t.io.files.get(at("a.js"))).toBe("abc");
  });

  it("Stop while waiting for the navigator's answer returns ABORTED", async () => {
    const t = setup();
    const p = t.host.askNavigator({ question: "Tabs?" });
    await t.run(new Promise((r) => setTimeout(r, 5)));
    await t.clock.advance(1000);
    await settle();
    t.router.reset();
    expect(await p).toMatch(/^ABORTED/);
  });

  it("Stop while the question is being asked returns ABORTED", async () => {
    const t = setup({ muted: false });
    const p = t.host.askNavigator({ question: "Tabs?" });
    await settle();
    t.host.cancelActive();
    expect(await t.run(p)).toMatch(/^ABORTED/);
  });

  it("a message queued while thinking answers the next question at once", async () => {
    const t = setup();
    t.router.onUtterance("spaces");
    expect(await t.host.askNavigator({ question: "Tabs or spaces?" })).toBe('The navigator answered: "spaces"');
  });

  it("calls after Stop are ABORTED, and an unexpected I/O error becomes an ERROR result", async () => {
    const t = setup({ speed: 0 });
    t.io.commit = async () => {
      throw new Error("disk full");
    };
    expect(await t.run(t.host.typeCode({ path: "a.js", code: "x", explanation: "" }))).toBe("ERROR: disk full");
    t.host.cancelActive();
    const late = t.host.say({ text: "late" });
    expect(await t.run(late)).toBe("said");
  });

  it("type_code without a code argument types nothing and still saves", async () => {
    const t = setup({ speed: 0 });
    expect(await t.run(t.host.typeCode({ path: "a.js", explanation: "" } as never))).toBe("typed 0 chars into a.js");
  });
});

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("ToolHost commits (f6, f7, f8)", () => {
  it("f6/f7: Stop while the commit is pending: it is cancelled natively, nothing is written, ABORTED", async () => {
    const t = setup({ speed: 0, files: { "a.js": "let b = 2;\n" } });
    const gate = deferred<void>();
    const commit = t.io.commit.bind(t.io);
    let committing = false;
    t.io.commit = async (...args) => {
      committing = true;
      await gate.promise;
      return commit(...args);
    };
    const p = t.host.replaceCode({ path: "a.js", find: "2", replace: "3", explanation: "" });
    for (let i = 0; i < 20 && !committing; i++) {
      await settle();
      await t.clock.advance(10);
    }
    const stopping = t.host.cancelActive();
    await settle();
    expect(t.io.cancelled.size).toBe(1);
    gate.resolve();
    await stopping;
    expect(await t.run(p)).toMatch(/^ABORTED/);
    expect(t.io.files.get(at("a.js"))).toBe("let b = 2;\n");
    expect(t.ui.of("editor_rollback").slice(-1)[0]!.content).toBe("let b = 2;\n");
  });

  it("f6: Enter while a finished file is being committed reports it fully typed and saved", async () => {
    const t = setup({ speed: 0 });
    const gate = deferred<void>();
    const commit = t.io.commit.bind(t.io);
    let committing = false;
    t.io.commit = async (...args) => {
      committing = true;
      await gate.promise;
      return commit(...args);
    };
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "" });
    for (let i = 0; i < 20 && !committing; i++) {
      await settle();
      await t.clock.advance(10);
    }
    t.router.onUtterance("wait");
    gate.resolve();
    expect(await t.run(p)).toMatch(/^INTERRUPTED.*fully typed and saved/s);
    expect(t.io.files.get(at("a.js"))).toBe("abc");
  });

  it("f6: a Stop that lands after the native commit reports what was saved", async () => {
    const t = setup({ speed: 0 });
    const gate = deferred<void>();
    const commit = t.io.commit.bind(t.io);
    let committed = false;
    t.io.commit = async (...args) => {
      const outcome = await commit(...args);
      committed = true;
      await gate.promise;
      return outcome;
    };
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "" });
    for (let i = 0; i < 20 && !committed; i++) {
      await settle();
      await t.clock.advance(10);
    }
    const stopping = t.host.cancelActive();
    gate.resolve();
    await stopping;
    const r = await t.run(p);
    expect(r).toMatch(/^ABORTED/);
    expect(r).toContain("a.js was fully typed and saved");
  });

  it("f7: an unreadable file is an error, never treated as missing", async () => {
    const t = setup({ speed: 0, files: { "a.js": "x" } });
    t.io.readFile = async () => {
      throw new Error("a.js is not UTF-8 text");
    };
    expect(await t.run(t.host.typeCode({ path: "a.js", code: "new", explanation: "" }))).toBe("ERROR: a.js is not UTF-8 text");
    expect(await t.run(t.host.replaceCode({ path: "a.js", find: "x", replace: "y", explanation: "" }))).toBe("ERROR: a.js is not UTF-8 text");
    expect(t.io.files.get(at("a.js"))).toBe("x");
  });

  it("f7: a file changed on disk while typing is left untouched, and the agent is told to re-read it", async () => {
    const t = setup({ speed: 10, files: { "a.js": "old\n" } });
    const p = t.host.typeCode({ path: "a.js", code: "brand new content\n", explanation: "" });
    await settle();
    await t.clock.advance(300);
    t.io.files.set(at("a.js"), "someone else's edit\n");
    const r = await t.run(p);
    expect(r).toMatch(/^ERROR: a\.js changed on disk while you were typing.*NOT saved.*Re-read it with view/s);
    expect(t.io.files.get(at("a.js"))).toBe("someone else's edit\n");
    expect(t.ui.of("editor_rollback").slice(-1)[0]!.content).toBe("someone else's edit\n");
  });

  it("f7: a file created by someone else while typing a new one is not overwritten", async () => {
    const t = setup({ speed: 10 });
    const p = t.host.typeCode({ path: "n.js", code: "mine\n", explanation: "" });
    await settle();
    await t.clock.advance(150);
    t.io.files.set(at("n.js"), "theirs\n");
    expect(await t.run(p)).toMatch(/^ERROR: n\.js changed on disk/);
    expect(t.io.files.get(at("n.js"))).toBe("theirs\n");
  });

  it("f7: an interruption does not save a partial edit over a newer file", async () => {
    const t = setup({ speed: 10, files: { "a.js": "old\n" } });
    const p = t.host.typeCode({ path: "a.js", code: "x".repeat(100), explanation: "" });
    await settle();
    await t.clock.advance(800);
    t.io.files.set(at("a.js"), "newer\n");
    t.router.onUtterance("wait");
    const r = await t.run(p);
    expect(r).toMatch(/^INTERRUPTED.*a\.js changed on disk while you were typing.*NOT saved/s);
    expect(t.io.files.get(at("a.js"))).toBe("newer\n");
  });

  it("f8: a partial replacement that reads like text elsewhere is described by a unique span that finishes it", async () => {
    const t = setup({ speed: 10, files: { "a.js": "ab\nQQ\n" } });
    const replace = "abcdefgh";
    const p = t.host.replaceCode({ path: "a.js", find: "QQ", replace, explanation: "" });
    for (let i = 0; i < 400; i++) {
      await settle();
      await t.clock.advance(20);
      if (t.ui.of("editor_insert").map((m) => m.text).join("").length >= 2) break;
    }
    t.router.onUtterance("hm");
    const result = await t.run(p);
    const partial = /<<<PARTIAL\n([\s\S]*)\nPARTIAL>>>/.exec(result)?.[1] ?? "";
    const full = /<<<REPLACE\n([\s\S]*)\nREPLACE>>>/.exec(result)?.[1] ?? "";
    const onDisk = t.io.files.get(at("a.js"))!;
    expect(onDisk.split(partial).length - 1).toBe(1);
    expect(await t.run(t.host.replaceCode({ path: "a.js", find: partial, replace: full, explanation: "" }))).toMatch(/^replaced/);
    expect(t.io.files.get(at("a.js"))).toBe(`ab\n${replace}\n`);
  });
});

describe("ToolHost: a deletion-only edit is complete only when fully deleted (round 2 f8)", () => {
  it("an interruption mid-deletion reports PARTLY applied, not fully applied", async () => {
    const t = setup({ speed: 10, files: { "a.js": "keep\n" + "D".repeat(60) + "\nend\n" } });
    const p = t.host.replaceCode({ path: "a.js", find: "D".repeat(60), replace: "", explanation: "" });
    for (let i = 0; i < 400; i++) {
      await settle();
      await t.clock.advance(20);
      if (t.ui.of("editor_delete").length >= 2) break;
    }
    t.router.onUtterance("wait");
    const r = await t.run(p);
    expect(r).toMatch(/PARTLY applied and saved/);
    expect(r).not.toMatch(/fully applied/);
  });
});

describe("ToolHost: Stop during replace_code's first read (round 2 f6)", () => {
  it("is seen: the edit never starts and the result is ABORTED", async () => {
    const t = setup({ speed: 0, files: { "a.js": "let b = 2;\n" } });
    const gate = deferred<void>();
    const read = t.io.readFile.bind(t.io);
    let reads = 0;
    t.io.readFile = async (abs) => {
      if (++reads === 1) await gate.promise;
      return read(abs);
    };
    const p = t.host.replaceCode({ path: "a.js", find: "2", replace: "3", explanation: "" });
    await settle();
    t.host.cancelActive();
    gate.resolve();
    expect(await t.run(p)).toMatch(/^ABORTED/);
    expect(t.ui.of("editor_open")).toEqual([]);
    expect(t.io.files.get(at("a.js"))).toBe("let b = 2;\n");
  });

  it("an Enter during the first read means the edit was NOT applied", async () => {
    const t = setup({ speed: 0, files: { "a.js": "let b = 2;\n" } });
    const gate = deferred<void>();
    const read = t.io.readFile.bind(t.io);
    let reads = 0;
    t.io.readFile = async (abs) => {
      if (++reads === 1) await gate.promise;
      return read(abs);
    };
    const p = t.host.replaceCode({ path: "a.js", find: "2", replace: "3", explanation: "" });
    await settle();
    t.router.onUtterance("wait");
    gate.resolve();
    expect(await t.run(p)).toMatch(/^INTERRUPTED.*NOT applied/s);
    expect(t.io.files.get(at("a.js"))).toBe("let b = 2;\n");
  });
});

describe("ToolHost: Enter during the narration of a complete edit (round 3 f9)", () => {
  it("a complete deletion (even of the whole file) is committed and reported fully applied", async () => {
    const t = setup({ speed: 0, muted: false, files: { "a.js": "DROP\n" } });
    const p = t.host.replaceCode({ path: "a.js", find: "DROP\n", replace: "", explanation: "Removing the dead line." });
    for (let i = 0; i < 50 && t.ui.of("editor_delete").length === 0; i++) {
      await settle();
      await t.clock.advance(20);
    }
    t.router.onUtterance("why?");
    const r = await t.run(p);
    expect(r).toMatch(/^INTERRUPTED/);
    expect(r).toMatch(/fully applied and saved/);
    expect(t.io.files.get(at("a.js"))).toBe("");
    expect(t.ui.of("editor_rollback")).toEqual([]);
  });

  it("a complete replacement is committed too, but Stop still rolls it back", async () => {
    const t = setup({ speed: 0, muted: false, files: { "a.js": "let b = 2;\n" } });
    const p = t.host.replaceCode({ path: "a.js", find: "2", replace: "3", explanation: "Bumping b." });
    for (let i = 0; i < 50 && t.ui.of("editor_insert").length === 0; i++) {
      await settle();
      await t.clock.advance(20);
    }
    t.router.onUtterance("ok");
    expect(await t.run(p)).toMatch(/fully applied and saved/);
    expect(t.io.files.get(at("a.js"))).toBe("let b = 3;\n");

    const s = setup({ speed: 0, muted: false, files: { "a.js": "let b = 2;\n" } });
    const q = s.host.replaceCode({ path: "a.js", find: "2", replace: "3", explanation: "Bumping b." });
    for (let i = 0; i < 50 && s.ui.of("editor_insert").length === 0; i++) {
      await settle();
      await s.clock.advance(20);
    }
    void s.host.cancelActive();
    expect(await s.run(q)).toMatch(/^ABORTED/);
    expect(s.io.files.get(at("a.js"))).toBe("let b = 2;\n");
  });
});

describe("ToolHost.showFile (user-requested)", () => {
  it("opens the file, outlines the lines, then speaks: no chapter, nothing written", async () => {
    const t = setup({ speed: 0, files: { "src/a.js": "one\ntwo\nthree\nfour\n" } });
    const r = await t.run(t.host.showFile({ path: "src/a.js", startLine: 2, endLine: 3, explanation: "This is where the score is kept." }));
    expect(r).toBe("showing src/a.js lines 2–3");
    expect(t.ui.of("editor_open")).toEqual([{ type: "editor_open", path: "src/a.js", content: "one\ntwo\nthree\nfour\n" }]);
    expect(t.ui.of("editor_focus")).toEqual([{ type: "editor_focus", path: "src/a.js", startLine: 2, endLine: 3 }]);
    // Shown before it is spoken about.
    const order = t.ui.messages.filter((m) => m.type === "editor_focus" || m.type === "sentence_start").map((m) => m.type);
    expect(order[0]).toBe("editor_focus");
    expect(t.ui.transcriptLog.map((e) => e.text)).toContain("This is where the score is kept.");
    expect(t.ui.of("edit_chapter")).toEqual([]);
    expect(t.io.files.get(at("src/a.js"))).toBe("one\ntwo\nthree\nfour\n");
  });

  it("without lines it shows the file; lines are swapped when reversed and clamped to the file", async () => {
    const t = setup({ speed: 0, files: { "a.js": "1\n2\n3\n" } });
    expect(await t.run(t.host.showFile({ path: "a.js" }))).toBe("showing a.js");
    expect(t.ui.of("editor_focus").slice(-1)[0]).toEqual({ type: "editor_focus", path: "a.js", startLine: null, endLine: null });
    expect(await t.run(t.host.showFile({ path: "a.js", startLine: 9, endLine: 2 }))).toBe("showing a.js lines 2–3");
    expect(t.ui.of("editor_focus").slice(-1)[0]).toEqual({ type: "editor_focus", path: "a.js", startLine: 2, endLine: 3 });
    expect(await t.run(t.host.showFile({ path: "a.js", startLine: 2 }))).toBe("showing a.js line 2");
  });

  it("refuses what is missing, a folder, or outside the workspace", async () => {
    const t = setup({ speed: 0, files: { "lib/a.js": "a" } });
    expect(await t.run(t.host.showFile({ path: "nope.js" }))).toMatch(/^ERROR: nope\.js does not exist/);
    expect(await t.run(t.host.showFile({ path: "lib" }))).toMatch(/^ERROR: lib is a folder/);
    expect(await t.run(t.host.showFile({ path: "../etc/passwd" }))).toMatch(/^ERROR: .*outside/);
    expect(await t.run(t.host.showFile({ path: "" }))).toMatch(/^ERROR: path is empty/);
    expect(t.ui.of("editor_focus")).toEqual([]);
  });
});

describe("ToolHost.deleteFile (user-requested)", () => {
  it("deletes a file like an edit: its card over the file for the pause, then it goes — a Deleted step with what it held", async () => {
    const t = setup({ speed: 0, files: { "old.js": "one\ntwo\n", "keep.js": "k" } });
    t.settings.pauseMs = 1000;
    const p = t.host.deleteFile({ path: "old.js", explanation: "Removing the unused opponent." });
    // The explanation is spoken first; then the card shows over the file.
    for (let i = 0; i < 200 && t.ui.of("edit_chapter").length === 0; i++) {
      await t.clock.advance(50);
      await settle();
    }
    expect(t.ui.of("edit_chapter")).toEqual([
      { type: "edit_chapter", file: "old.js", title: "Deleted `old.js`", mode: "delete", startLine: 1, endLine: 2, switched: false, previous: null, explanation: "Removing the unused opponent.", plan: { added: 0, removed: 2, modified: 0 } },
    ]);
    expect(t.ui.of("editor_open")).toMatchObject([{ path: "old.js", content: "one\ntwo\n" }]);
    expect(t.io.files.has(at("old.js"))).toBe(true);
    const r = await t.run(p);
    expect(r).toBe("deleted old.js");
    expect(t.io.files.has(at("old.js"))).toBe(false);
    expect(t.io.files.has(at("keep.js"))).toBe(true);
    expect(t.ui.of("file_deleted")).toEqual([{ type: "file_deleted", path: "old.js", before: "one\ntwo\n", title: "Deleted `old.js`", staged: true }]);
    expect(t.ui.of("edit_phase").map((m) => m.phase)).toEqual(["card", "end"]);
    expect(t.ui.transcriptLog.map((e) => e.text)).toContain("Removing the unused opponent.");
  });

  it("deletes a folder file by file: each shows under its card, then goes; the folder goes last", async () => {
    const t = setup({ speed: 0, files: { "lib/a.js": "a", "lib/b.js": "b", "x.js": "x" } });
    const r = await t.run(t.host.deleteFile({ path: "lib", explanation: "" }));
    expect(r).toBe("deleted directory lib (2 files)");
    expect(t.ui.of("edit_chapter").map((m) => [m.file, m.mode, m.title])).toEqual([
      ["lib/a.js", "delete", "Deleted `lib`"],
      ["lib/b.js", "delete", "Deleted `lib`"],
    ]);
    expect(t.ui.of("file_deleted").map((m) => [m.path, m.staged])).toEqual([
      ["lib/a.js", true],
      ["lib/b.js", true],
    ]);
    // Each file goes before the next one's card.
    const order = t.ui.messages.filter((m) => m.type === "edit_chapter" || m.type === "file_deleted").map((m) => `${m.type}:${"file" in m ? m.file : m.path}`);
    expect(order).toEqual(["edit_chapter:lib/a.js", "file_deleted:lib/a.js", "edit_chapter:lib/b.js", "file_deleted:lib/b.js"]);
    expect([...t.io.files.keys()]).toEqual([at("x.js")]);
  });

  it("a delete's card shows at least 300 ms (÷ the player speed), even with no pause between edits", async () => {
    const t = setup({ speed: 0, files: { "a.js": "a" } });
    t.settings.pauseMs = 0;
    await t.run(t.host.deleteFile({ path: "a.js", explanation: "" }));
    expect(t.ui.of("edit_phase").filter((m) => m.phase === "card")).toEqual([{ type: "edit_phase", phase: "card", ms: 300 }]);
    t.io.files.set(at("b.js"), "b");
    t.settings.playSpeed = 2;
    await t.run(t.host.deleteFile({ path: "b.js", explanation: "" }));
    expect(t.ui.of("edit_phase").filter((m) => m.phase === "card").slice(-1)[0]).toEqual({ type: "edit_phase", phase: "card", ms: 150 });
  });

  it("a folder whose files go unlisted (node_modules) is still one Deleted step, with the real count", async () => {
    const t = setup({ speed: 0 });
    t.io.deletePath = async () => ({ removed: [], dir: true, total: 1234 });
    expect(await t.run(t.host.deleteFile({ path: "node_modules", explanation: "" }))).toBe("deleted directory node_modules (1234 files)");
    expect(t.ui.of("file_deleted")).toEqual([{ type: "file_deleted", path: "node_modules", before: null, title: "Deleted `node_modules`" }]);
  });

  it("refuses what is missing, outside the workspace, the workspace itself or .git", async () => {
    const t = setup({ speed: 0, files: { "a.js": "a" } });
    expect(await t.run(t.host.deleteFile({ path: "nope.js", explanation: "" }))).toMatch(/^ERROR: nope\.js does not exist/);
    expect(await t.run(t.host.deleteFile({ path: "../etc/passwd", explanation: "" }))).toMatch(/^ERROR: .*outside/);
    expect(await t.run(t.host.deleteFile({ path: ".", explanation: "" }))).toMatch(/^ERROR: .*the workspace itself/);
    expect(await t.run(t.host.deleteFile({ path: ".git/config", explanation: "" }))).toMatch(/^ERROR: .*\.git/);
    expect(t.io.files.has(at("a.js"))).toBe(true);
    expect(t.ui.of("file_deleted")).toEqual([]);
  });

  it("waits while the gate is held", async () => {
    const t = setup({ speed: 0, files: { "a.js": "a" } });
    t.gate.pause();
    const p = t.host.deleteFile({ path: "a.js", explanation: "" });
    await t.clock.advance(5000);
    await settle();
    expect(t.io.files.has(at("a.js"))).toBe(true);
    t.gate.resume();
    expect(await t.run(p)).toBe("deleted a.js");
  });

  it("a built-in delete request is a delete_file", async () => {
    const t = setup({ speed: 0, files: { "a.js": "a" } });
    const r = await t.run(t.host.builtinWrite({ kind: "write", toolCallId: "c1", path: at("a.js"), content: null, intention: "Remove it", deleted: true, moved: false }));
    expect(r).toBe("applied");
    expect(t.io.files.has(at("a.js"))).toBe(false);
  });
});

describe("ToolHost.runCommand never writes files (AT-5)", () => {
  it("refuses a command that plainly writes files, without running it, and tells the agent which tools to use", async () => {
    const t = setup({ speed: 0 });
    const r = await t.run(t.host.runCommand({ command: "touch notes.txt && ls -l notes.txt", explanation: "Creating notes." }));
    expect(r).toMatch(/^REFUSED: `touch notes.txt && ls -l notes.txt` was NOT run because it uses touch/);
    expect(r).toMatch(/type_code or replace_code/);
    expect(t.io.ran).toEqual([]);
    expect(t.ui.of("term_start")).toEqual([]);
    expect(t.ui.transcriptLog.filter((e) => e.role === "warning").map((e) => e.text)).toEqual([
      "Refused: touch notes.txt && ls -l notes.txt — it uses touch, which creates, changes, moves or deletes files",
    ]);
  });

  it("files a command changed (an install, a build, codegen) are steps the navigator sees, named in the result — no warning", async () => {
    const t = setup({ speed: 0, files: { "a.js": "x", "old.txt": "y" } });
    const r = await t.run(t.host.runCommand({ command: "npm run gen", explanation: "" }));
    expect(r).toMatch(/exit code 0/);
    expect(r).not.toMatch(/WARNING/);
    expect(r).toMatch(/Files it changed \(shown to the navigator as steps\): a\.js \(modified\), gen\/out\.json \(added\), old\.txt \(deleted\)\./);
    expect(t.ui.of("file_changed")).toEqual([
      { type: "file_changed", path: "a.js", before: null, after: "changed", title: "Changed by `npm run gen`" },
      { type: "file_changed", path: "gen/out.json", before: null, after: "{}", title: "Changed by `npm run gen`" },
    ]);
    expect(t.ui.transcriptLog.filter((e) => e.role === "warning")).toEqual([]);
    expect(t.ui.transcriptLog.map((e) => e.text)).toContain("The command deleted old.txt.");
  });

  it("a very large changed file (a lockfile) is named, not recorded as a step", async () => {
    const t = setup({ speed: 0, files: { "a.js": "x" } });
    t.io.runCommand = async (command) => {
      t.io.ran.push(command);
      t.io.files.set(at("package-lock.json"), "x".repeat(300_000));
      return { code: 0, output: "", timedOut: false, killed: false };
    };
    const r = await t.run(t.host.runCommand({ command: "npm install", explanation: "" }));
    expect(r).toMatch(/package-lock\.json \(added\)/);
    expect(t.ui.of("file_changed")).toEqual([]);
  });

  it("git mv runs (a move has nothing to type): the move is a step, Renamed `a` → `b`, with no warning", async () => {
    const t = setup({ speed: 0, files: { "old.js": "let a = 1;\n" } });
    const r = await t.run(t.host.runCommand({ command: "git mv old.js src/new.js", explanation: "Moving it." }));
    expect(t.io.ran).toEqual(["git mv old.js src/new.js"]);
    expect(r).toMatch(/exit code 0/);
    expect(r).toMatch(/Moved: old\.js → src\/new\.js/);
    expect(r).not.toMatch(/WARNING/);
    expect(t.ui.of("file_changed")).toEqual([{ type: "file_changed", path: "src/new.js", before: null, after: "let a = 1;\n", title: "Renamed `old.js` → `src/new.js`" }]);
    expect(t.ui.transcriptLog.filter((e) => e.role === "warning")).toEqual([]);
  });

  it("a command that changes nothing gets no warning", async () => {
    const t = setup({ speed: 0, files: { "a.js": "x" } });
    const r = await t.run(t.host.runCommand({ command: "echo ok", explanation: "" }));
    expect(r).not.toMatch(/WARNING/);
    expect(t.ui.transcriptLog.some((e) => e.role === "warning")).toBe(false);
  });

  it("without a snapshot (or when it fails) the command still runs and reports normally", async () => {
    const t = setup({ speed: 0 });
    t.io.snapshot = async () => {
      throw new Error("too big");
    };
    expect(await t.run(t.host.runCommand({ command: "echo ok", explanation: "" }))).toMatch(/exit code 0/);
  });
});

describe("ToolHost playback (ADR 052)", () => {
  it("round 2 #4: a first append to a missing file says it did not exist", async () => {
    const t = setup({ speed: 0 });
    await t.run(t.host.typeCode({ path: "new.js", code: "x", explanation: "", mode: "append" }));
    expect(t.ui.of("editor_open")).toEqual([{ type: "editor_open", path: "new.js", content: "", original: null }]);
  });

  it("review #4: an overwrite says what the file was before it (or that it did not exist)", async () => {
    const t = setup({ speed: 0, files: { "old.js": "OLD" } });
    await t.run(t.host.typeCode({ path: "old.js", code: "new", explanation: "" }));
    await t.run(t.host.typeCode({ path: "fresh.js", code: "x", explanation: "" }));
    await t.run(t.host.typeCode({ path: "old.js", code: "+", explanation: "", mode: "append" }));
    expect(t.ui.of("editor_open")).toEqual([
      // An overwrite of an existing file opens it as it is and types only the differences (ADR 054).
      { type: "editor_open", path: "old.js", content: "OLD", original: "OLD" },
      { type: "editor_open", path: "fresh.js", content: "", original: null },
      { type: "editor_open", path: "old.js", content: "new", original: "new" },
    ]);
  });

  it("speaks sentence by sentence, marking where each starts and ends", async () => {
    const t = setup({ muted: false });
    const p = t.host.say({ text: "First one. Second one." });
    await settle();
    expect(t.spoken).toEqual(["First one."]);
    t.pendingSpeech.shift()!();
    await settle();
    expect(t.spoken).toEqual(["First one.", "Second one."]);
    t.pendingSpeech.shift()!();
    expect(await t.run(p)).toBe("said");
    const marks = t.ui.messages.filter((m) => m.type === "sentence_start" || m.type === "sentence_end");
    expect(marks).toEqual([
      { type: "sentence_start", text: "First one." },
      { type: "sentence_end" },
      { type: "sentence_start", text: "Second one." },
      { type: "sentence_end" },
    ]);
  });

  it("a held gate keeps a finished step's result back, and the next step from starting", async () => {
    const t = setup({ speed: 0, muted: false });
    const first = t.host.typeCode({ path: "a.js", code: "abc", explanation: "Typing a." });
    const second = t.host.typeCode({ path: "b.js", code: "def", explanation: "" });
    let firstResult: string | undefined;
    void first.then((r) => (firstResult = r));
    await settle();
    // Typed, and its explanation ends just as the navigator rewinds: nothing reaches disk while held (review #1).
    t.gate.pause();
    t.pendingSpeech.shift()!();
    await t.clock.advance(5000);
    await settle();
    expect(t.io.files.has(at("a.js"))).toBe(false);
    expect(t.gate.busy).toBe(false);
    expect(firstResult).toBeUndefined();
    expect(t.ui.of("editor_open").map((m) => m.path)).toEqual(["a.js"]);
    t.gate.resume();
    expect(await t.run(first)).toBe("typed 3 chars into a.js");
    expect(t.io.files.get(at("a.js"))).toBe("abc");
    expect(await t.run(second)).toBe("typed 3 chars into b.js");
    expect(t.ui.of("editor_open").map((m) => m.path)).toEqual(["a.js", "b.js"]);
  });
});

describe("ToolHost review round 1", () => {
  /** A promise the test resolves. */
  function deferred<T = void>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("#1 a native commit in flight is visible, and settles before anything may rewind", async () => {
    const t = setup({ speed: 0 });
    const write = deferred();
    const commit = t.io.commit.bind(t.io);
    t.io.commit = async (...a) => {
      await write.promise;
      return commit(...a);
    };
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "" });
    await settle();
    expect(t.gate.inFlight()).toEqual(["write"]);
    let settled = false;
    void t.gate.drained().then(() => (settled = true));
    await settle();
    expect(settled).toBe(false);
    write.resolve();
    await settle();
    expect(settled).toBe(true);
    expect(t.gate.busy).toBe(false);
    expect(await t.run(p)).toBe("typed 3 chars into a.js");
  });

  it("#2 an edit read while held publishes no frame until playback is live", async () => {
    const t = setup({ speed: 0, files: { "a.js": "OLD" } });
    const read = deferred();
    const readFile = t.io.readFile.bind(t.io);
    t.io.readFile = async (abs) => {
      await read.promise;
      return readFile(abs);
    };
    const p = t.host.replaceCode({ path: "a.js", find: "OLD", replace: "NEW", explanation: "" });
    await settle();
    t.gate.pause();
    read.resolve();
    await t.clock.advance(2000);
    await settle();
    expect(t.ui.of("editor_open")).toEqual([]);
    t.gate.resume();
    expect(await t.run(p)).toMatch(/^replaced/);
    expect(t.ui.of("editor_open")).toHaveLength(1);
  });

  it("#2 a command prepared while held does not launch, or show, until playback is live", async () => {
    const t = setup({ muted: true });
    const snap = deferred();
    const snapshot = t.io.snapshot.bind(t.io);
    t.io.snapshot = async () => {
      await snap.promise;
      return snapshot();
    };
    const p = t.host.runCommand({ command: "echo hi", explanation: "" });
    await settle();
    t.gate.pause();
    snap.resolve();
    await t.clock.advance(2000);
    await settle();
    expect(t.io.ran).toEqual([]);
    expect(t.ui.of("term_start")).toEqual([]);
    t.gate.resume();
    expect(await t.run(p)).toMatch(/exit code 0/);
    expect(t.io.ran).toEqual(["echo hi"]);
  });

  it("#3 a failing tool returns an ERROR, and only through the gate", async () => {
    const t = setup({ muted: false });
    t.host = new ToolHost({
      workspace: ws,
      clock: t.clock,
      gate: t.gate,
      router: t.router,
      speech: { speak: () => Promise.reject(new Error("voice broke")) },
      ui: t.ui,
      io: t.io,
      settings: () => t.settings,
    });
    t.gate.pause();
    let result: string | undefined;
    let failed = false;
    t.host.askNavigator({ question: "Shall I?" }).then(
      (r) => (result = r),
      () => (failed = true),
    );
    await t.clock.advance(2000);
    await settle();
    expect([result, failed]).toEqual([undefined, false]);
    t.gate.resume();
    await settle();
    expect(failed).toBe(false);
    expect(result).toBe("ERROR: voice broke");
  });
});

describe("ToolHost review round 2", () => {
  it("#1 every frame, write, launch and result happens at a live moment, even when a rewind lands right after each check", async () => {
    const gate = new HostileGate();
    const t = setup({ speed: 0, muted: true, gate, files: { "b.js": "OLD\n" } });
    const actedWhilePaused: string[] = [];
    const frames = new Set(["editor_open", "editor_insert", "editor_delete", "sentence_start", "term_start", "waiting_for_navigator", "tool_result"]);
    const broadcast = t.ui.broadcast.bind(t.ui);
    t.ui.broadcast = (m) => {
      if (frames.has(m.type) && gate.raw) actedWhilePaused.push(m.type);
      broadcast(m);
    };
    const commit = t.io.commit.bind(t.io);
    t.io.commit = (...a) => {
      if (gate.raw) actedWhilePaused.push("commit");
      return commit(...a);
    };
    const runCommand = t.io.runCommand.bind(t.io);
    t.io.runCommand = (...a) => {
      if (gate.raw) actedWhilePaused.push("runCommand");
      return runCommand(...a);
    };
    const track = (p: Promise<string>) => p;
    await t.run(track(t.host.say({ text: "One. Two." })));
    await t.run(track(t.host.typeCode({ path: "a.js", code: "abc", explanation: "Typing." })));
    await t.run(track(t.host.replaceCode({ path: "b.js", find: "OLD", replace: "NEW", explanation: "" })));
    await t.run(track(t.host.runCommand({ command: "echo hi", explanation: "" })));
    const asked = track(t.host.askNavigator({ question: "Shall I?" }));
    await t.run(new Promise<void>((r) => setTimeout(r, 0)).then(async () => {
      for (let i = 0; i < 200 && t.router.state !== "asking"; i++) {
        await settle();
        await t.clock.advance(50);
      }
    }));
    gate.hostile = false;
    t.router.onUtterance("yes");
    await t.run(asked);
    expect(actedWhilePaused).toEqual([]);
    expect(t.io.files.get(at("a.js"))).toBe("abc");
    expect(t.io.files.get(at("b.js"))).toBe("NEW\n");
  });

  it("#1 a failing call's ERROR also waits for a live moment", async () => {
    const gate = new HostileGate();
    const t = setup({ muted: false, gate });
    t.host = new ToolHost({ workspace: ws, clock: t.clock, gate, router: t.router, speech: { speak: () => Promise.reject(new Error("voice broke")) }, ui: t.ui, io: t.io, settings: () => t.settings });
    const handedBackWhilePaused: boolean[] = [];
    const broadcast = t.ui.broadcast.bind(t.ui);
    t.ui.broadcast = (m) => {
      if (m.type === "tool_result") handedBackWhilePaused.push(gate.raw);
      broadcast(m);
    };
    expect(await t.run(t.host.say({ text: "Hi." }))).toBe("ERROR: voice broke");
    expect(handedBackWhilePaused).toEqual([false]);
  });

  it("#1 Stop while an edit waits to be saved never writes", async () => {
    const t = setup({ speed: 0, muted: false });
    let commits = 0;
    const commit = t.io.commit.bind(t.io);
    t.io.commit = (...a) => (commits++, commit(...a));
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "Typing." });
    await settle();
    t.gate.pause();
    t.pendingSpeech.shift()!();
    await t.clock.advance(1000);
    await settle();
    const cancelling = t.host.cancelActive();
    t.gate.resume();
    await cancelling;
    expect(await t.run(p)).toMatch(/^ABORTED/);
    expect(commits).toBe(0);
    expect(t.io.files.has(at("a.js"))).toBe(false);
  });

  it("#1 an interrupted edit waiting to be saved is saved only at live", async () => {
    const t = setup({ speed: 0, muted: false });
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "Typing." });
    await settle();
    t.gate.pause();
    t.router.onUtterance("hm");
    await t.clock.advance(1000);
    await settle();
    expect(t.io.files.has(at("a.js"))).toBe(false);
    t.gate.resume();
    expect(await t.run(p)).toMatch(/^INTERRUPTED/);
    expect(t.io.files.get(at("a.js"))).toBe("abc");
  });

  it("#2 a native write and a running command hold the gate busy until they end", async () => {
    const t = setup({ speed: 0, muted: true });
    let release!: () => void;
    const commit = t.io.commit.bind(t.io);
    t.io.commit = (...a) => new Promise((r) => (release = () => r(commit(...a))));
    const edit = t.host.typeCode({ path: "a.js", code: "abc", explanation: "" });
    for (let i = 0; i < 20 && !t.gate.busy; i++) await settle();
    expect(t.gate.inFlight()).toEqual(["write"]);
    release();
    await t.run(edit);
    expect(t.gate.busy).toBe(false);
    const cmd = t.host.runCommand({ command: "sleep 9", explanation: "" });
    for (let i = 0; i < 20 && !t.gate.busy; i++) await settle();
    expect(t.gate.inFlight()).toEqual(["command"]);
    await t.host.cancelActive();
    await t.run(cmd);
    expect(t.gate.busy).toBe(false);
  });
});

describe("ToolHost review round 3", () => {
  function deferred<T = void>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("#1 Stop cancels an edit queued while rewound: it never starts, writes nothing and returns ABORTED", async () => {
    const t = setup({ speed: 0 });
    // Rewound: the gate is held, and an edit is waiting to start.
    t.gate.pause();
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "" });
    await t.clock.advance(500);
    await settle();
    // Stop: the controller cancels and goes live (resuming the gate) in one go.
    const stopping = t.host.cancelActive();
    t.gate.resume();
    await stopping;
    expect(await t.run(p)).toMatch(/^ABORTED/);
    expect(t.io.files.has(at("a.js"))).toBe(false);
    expect(t.ui.of("editor_open")).toEqual([]);
  });

  it("#3 after Stop with a stuck write, the next turn's tools run, and the old call's late completion shows nothing", async () => {
    const t = setup({ speed: 0 });
    const stuck = deferred();
    const commit = t.io.commit.bind(t.io);
    t.io.commit = async (...a) => {
      await stuck.promise;
      return commit(...a);
    };
    let oldResult: string | undefined;
    void t.host.typeCode({ path: "a.js", code: "abc", explanation: "" }).then((r) => (oldResult = r));
    for (let i = 0; i < 20 && !t.gate.busy; i++) await settle();
    expect(t.gate.inFlight()).toEqual(["write"]);
    const stopping = t.host.cancelActive();
    // The write is stuck: Stop waits a bounded moment for it, then retires the turn.
    await t.clock.advance(STOP_SETTLE_MS);
    await stopping;
    t.router.turnStarted();
    const framesBefore = t.ui.messages.length;
    expect(await t.run(t.host.say({ text: "Next turn." }))).toBe("said");
    stuck.resolve();
    await t.clock.advance(500);
    await settle();
    const late = t.ui.messages.slice(framesBefore).filter((m) => m.type !== "sentence_start" && m.type !== "sentence_end" && !(m.type === "tool_result" && m.tool === "say"));
    expect(late).toEqual([]);
    expect(oldResult === undefined || oldResult.startsWith("ABORTED")).toBe(true);
  });

  it("#2 a running command's token is kept after Stop until its process has actually ended", async () => {
    const t = setup({ muted: true });
    const exited = deferred<PairCommandResult>();
    t.io.runCommand = () => exited.promise;
    const p = t.host.runCommand({ command: "npm test", explanation: "" });
    for (let i = 0; i < 20 && !t.gate.busy; i++) await settle();
    expect(t.gate.inFlight()).toEqual(["command"]);
    // Stop: the file-op cancellation settles at once; the process is still alive.
    await t.host.cancelActive();
    await settle();
    expect(t.gate.inFlight()).toEqual(["command"]);
    exited.resolve({ code: null, output: "", timedOut: false, killed: true });
    await t.run(p);
    expect(t.gate.busy).toBe(false);
  });
});

describe("built-in reads ask the gate (review round 3 #4)", () => {
  it("approves at live, holds while rewound, and denies after a Stop", async () => {
    const t = setup();
    expect(await t.host.readGate()).toBe("approved");
    t.gate.pause();
    let held: string | undefined;
    void t.host.readGate().then((r) => (held = r));
    await t.clock.advance(1000);
    await settle();
    expect(held).toBeUndefined();
    t.gate.resume();
    await settle();
    expect(held).toBe("approved");
    t.gate.pause();
    let stopped: string | undefined;
    void t.host.readGate().then((r) => (stopped = r));
    await settle();
    const stopping = t.host.cancelActive();
    t.gate.resume();
    await stopping;
    await settle();
    expect(stopped).toBe("denied");
  });
});

describe("ToolHost edit transitions (ADR 054)", () => {
  const beats = (t: ReturnType<typeof setup>) =>
    t.ui.messages
      .filter((m) => ["edit_chapter", "edit_phase", "editor_open", "editor_highlight", "sentence_start", "editor_insert", "editor_delete", "editor_saved"].includes(m.type))
      .map((m) => (m.type === "edit_phase" ? `phase:${m.phase}` : m.type))
      .filter((x, i, all) => x !== all[i - 1]);

  it("shows a chapter card, pauses, narrates in full, and only then types", async () => {
    const t = setup({ muted: false, speed: 40, files: { "a.js": "one\ntwo\nthree\n" } });
    t.settings.pauseMs = 1200;
    t.settings.narrateFirst = true;
    const p = t.host.replaceCode({ path: "a.js", find: "two\n", replace: "TWO\n", explanation: "Shouting two. It is louder.", title: "Shout two" });
    await settle();
    expect(t.ui.of("edit_chapter")).toEqual([
      {
        type: "edit_chapter",
        file: "a.js",
        title: "Shout two",
        mode: "replace",
        startLine: 2,
        endLine: 2,
        switched: false,
        previous: null,
        explanation: "Shouting two. It is louder.",
        plan: { added: 1, removed: 1, modified: 1 },
      },
    ]);
    expect(t.ui.of("edit_phase")).toEqual([{ type: "edit_phase", phase: "card", ms: 1200 }]);
    await t.clock.advance(1100);
    expect(t.ui.of("edit_phase")).toHaveLength(1);
    await t.clock.advance(200);
    await settle();
    expect(t.ui.of("edit_phase").map((m) => m.phase)).toEqual(["card", "narrate"]);
    // The whole explanation is spoken before a character changes.
    t.pendingSpeech.shift()!();
    await settle();
    expect(t.ui.of("editor_insert")).toEqual([]);
    t.pendingSpeech.shift()!();
    expect(await t.run(p)).toMatch(/^replaced/);
    expect(beats(t)).toEqual(["edit_chapter", "editor_open", "editor_highlight", "phase:card", "phase:narrate", "sentence_start", "phase:type", "editor_delete", "editor_insert", "editor_saved"]);
  });

  it("lingers on each finished change for the pause between changes, then moves to the next and starts it at once", async () => {
    const t = setup({ speed: 0, files: { "a.js": "a\nb\nc\nd\ne\n" } });
    t.settings.pauseMs = 0;
    t.settings.changePauseMs = 500;
    const inserts = () => t.ui.of("editor_insert").map((m) => m.text).join("");
    const p = t.host.replaceCode({ path: "a.js", find: "a\nb\nc\nd\ne\n", replace: "A\nb\nc\nd\nE\n", explanation: "" });
    await settle();
    await t.clock.advance(10);
    await settle();
    // Bottom-up: the last line's change first, then a linger on it.
    expect(inserts()).toBe("E");
    await t.clock.advance(400);
    await settle();
    expect(inserts()).toBe("E");
    await t.clock.advance(150);
    await settle();
    expect(inserts()).toBe("EA");
    expect(await t.run(p)).toMatch(/^replaced/);
    expect(t.io.files.get(at("a.js"))).toBe("A\nb\nc\nd\nE\n");
  });

  it("between two edits it lingers on the finished one for half the pause, then shows the next card for the other half", async () => {
    const t = setup({ speed: 0 });
    t.settings.pauseMs = 1000;
    await t.run(t.host.typeCode({ path: "a.js", code: "a\n", explanation: "" }));
    expect(t.ui.of("edit_phase").filter((m) => m.phase === "card")).toEqual([{ type: "edit_phase", phase: "card", ms: 1000 }]);
    const p = t.host.typeCode({ path: "b.js", code: "b\n", explanation: "" });
    await settle();
    expect(t.ui.of("edit_chapter")).toHaveLength(1);
    await t.clock.advance(400);
    await settle();
    expect(t.ui.of("edit_chapter")).toHaveLength(1);
    await t.clock.advance(150);
    await settle();
    expect(t.ui.of("edit_chapter")).toHaveLength(2);
    expect(t.ui.of("edit_phase").filter((m) => m.phase === "card").slice(-1)[0]).toEqual({ type: "edit_phase", phase: "card", ms: 500 });
    await t.run(p);
    // After something else (a sentence), the next edit's card gets the whole pause.
    await t.run(t.host.say({ text: "Next." }));
    const q = t.host.typeCode({ path: "c.js", code: "c\n", explanation: "" });
    await settle();
    expect(t.ui.of("edit_chapter")).toHaveLength(3);
    expect(t.ui.of("edit_phase").filter((m) => m.phase === "card").slice(-1)[0]).toEqual({ type: "edit_phase", phase: "card", ms: 1000 });
    await t.run(q);
  });

  it("titles an edit with the explanation's first sentence when it has no title", async () => {
    const t = setup({ speed: 0 });
    await t.run(t.host.typeCode({ path: "n.js", code: "x\ny\n", explanation: "Adding the n file. Then more." }));
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ title: "Adding the n file.", mode: "new", startLine: 1, endLine: 2 });
  });

  it("marks a card that moves to another file as a switch", async () => {
    const t = setup({ speed: 0, files: { "a.js": "a\n" } });
    await t.run(t.host.typeCode({ path: "a.js", code: "b\n", explanation: "", mode: "append" }));
    await t.run(t.host.typeCode({ path: "a.js", code: "c\n", explanation: "", mode: "append" }));
    await t.run(t.host.typeCode({ path: "b.js", code: "x\n", explanation: "" }));
    expect(t.ui.of("edit_chapter").map((c) => [c.file, c.mode, c.switched, c.previous, c.startLine])).toEqual([
      ["a.js", "append", false, null, 2],
      ["a.js", "append", false, "a.js", 3],
      ["b.js", "new", true, "a.js", 1],
    ]);
  });

  it("holds the card's pause, and every beat, while the gate is held", async () => {
    const t = setup({ muted: false, speed: 40 });
    t.settings.pauseMs = 1000;
    t.settings.narrateFirst = true;
    const p = t.host.typeCode({ path: "a.js", code: "abc", explanation: "Typing." });
    await settle();
    t.gate.pause();
    await t.clock.advance(5000);
    await settle();
    expect(t.ui.of("edit_phase").map((m) => m.phase)).toEqual(["card"]);
    t.gate.resume();
    await t.clock.advance(1100);
    await settle();
    expect(t.ui.of("edit_phase").map((m) => m.phase)).toEqual(["card", "narrate"]);
    t.pendingSpeech.shift()!();
    expect(await t.run(p)).toBe("typed 3 chars into a.js");
  });

  it("every beat happens at a live moment, even when a rewind lands right after each check", async () => {
    const gate = new HostileGate();
    const t = setup({ speed: 0, muted: true, gate, files: { "b.js": "OLD\nkeep\n" } });
    t.settings.pauseMs = 300;
    t.settings.narrateFirst = true;
    const actedWhilePaused: string[] = [];
    const broadcast = t.ui.broadcast.bind(t.ui);
    t.ui.broadcast = (m) => {
      // A save's frames come with its write, whose token a rewind waits for (ADR 052).
      if (gate.raw && !["work_files", "editor_saved", "editor_rollback"].includes(m.type)) actedWhilePaused.push(m.type);
      broadcast(m);
    };
    await t.run(t.host.replaceCode({ path: "b.js", find: "OLD\nkeep\n", replace: "NEW\nkeep\n", explanation: "Renaming." }));
    expect(actedWhilePaused).toEqual([]);
    expect(t.io.files.get(at("b.js"))).toBe("NEW\nkeep\n");
  });

  it("an interruption during the narration leaves the edit NOT applied", async () => {
    const t = setup({ muted: false, speed: 40, files: { "a.js": "x\n" } });
    t.settings.narrateFirst = true;
    const p = t.host.replaceCode({ path: "a.js", find: "x\n", replace: "y\n", explanation: "Changing x." });
    await settle();
    expect(t.router.onUtterance("wait")).toBe("interrupted");
    expect(await t.run(p)).toMatch(/The edit to a\.js was NOT applied/);
    expect(t.ui.of("editor_insert")).toEqual([]);
    expect(t.io.files.get(at("a.js"))).toBe("x\n");
  });

  it("types only what differs in a replacement, bottom-up, with the same result", async () => {
    const t = setup({ speed: 40, files: { "f.js": "head\nfunction f() {\n  a();\n  b();\n  c();\n}\n" } });
    const find = "function f() {\n  a();\n  b();\n  c();\n}\n";
    const replace = "function f() {\n  a(1);\n  b();\n  c(3);\n}\n";
    expect(await t.run(t.host.replaceCode({ path: "f.js", find, replace, explanation: "" }))).toMatch(/^replaced/);
    expect(t.io.files.get(at("f.js"))).toBe(`head\n${replace}`);
    expect(t.ui.of("editor_delete")).toEqual([]);
    expect(t.ui.of("editor_insert").map((m) => m.text)).toEqual(["3", "1"]);
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ startLine: 3, endLine: 5 });
  });

  it("an overwrite of an existing file animates only the differences", async () => {
    const t = setup({ speed: 40, files: { "a.js": "keep1\nold\nkeep2\n" } });
    expect(await t.run(t.host.typeCode({ path: "a.js", code: "keep1\nnew\nkeep2\n", explanation: "" }))).toBe("typed 16 chars into a.js");
    expect(t.io.files.get(at("a.js"))).toBe("keep1\nnew\nkeep2\n");
    expect(t.ui.of("editor_open")[0]).toMatchObject({ content: "keep1\nold\nkeep2\n" });
    expect(t.ui.of("editor_insert").map((m) => m.text).join("")).toBe("new");
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ mode: "overwrite", startLine: 2, endLine: 2 });
  });

  it("an interrupted minimal overwrite is saved and says exactly how to finish it", async () => {
    const t = setup({ speed: 10, files: { "a.js": "top\nAAAA\nmid\nBBBB\nend\n" } });
    const code = "top\nAAAAAAAAAAAAAAAAAAAA\nmid\nBBBBBBBBBBBBBBBBBBBB\nend\n";
    const p = t.host.typeCode({ path: "a.js", code, explanation: "" });
    await settle();
    await t.clock.advance(1500);
    await settle();
    t.router.onUtterance("hold on");
    const result = await t.run(p);
    expect(result).toMatch(/^INTERRUPTED.*PARTLY applied and saved/);
    const region = /<<<PARTIAL\n([\s\S]*)\nPARTIAL>>>/.exec(result)?.[1] ?? "";
    const replace = /<<<REPLACE\n([\s\S]*)\nREPLACE>>>/.exec(result)?.[1] ?? "";
    expect(region.length).toBeGreaterThan(0);
    expect(await t.run(t.host.replaceCode({ path: "a.js", find: region, replace, explanation: "" }))).toMatch(/^replaced/);
    expect(t.io.files.get(at("a.js"))).toBe(code);
  });
});

describe("ToolHost review round 1 (ADR 054)", () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("#1 an interruption at any moment of an emoji edit saves whole characters", async () => {
    const before = "say(\"😀😀😀 hi 🎉\");\n";
    const after = "say(\"😁😂😃 yo 🎊🎊\");\n";
    for (let ms = 0; ms <= 2400; ms += 150) {
      const t = setup({ speed: 12, files: { "e.js": before } });
      const p = t.host.replaceCode({ path: "e.js", find: before, replace: after, explanation: "" });
      await settle();
      await t.clock.advance(ms);
      await settle();
      t.router.onUtterance("wait");
      const result = await t.run(p);
      const saved = t.io.files.get(at("e.js"))!;
      expect(saved, `at ${ms} ms: ${result.slice(0, 60)}`).not.toMatch(LONE);
      for (const m of t.ui.of("editor_insert")) expect(m.text).not.toMatch(LONE);
    }
  });

  it("#4 a region too big to diff is applied in one gated step: an interruption never saves it half done", async () => {
    const body = "a\nb\n".repeat(1100);
    const before = `Z\n${body}Z\n`;
    const after = `Y\n${"a\nb\n".repeat(550)}c\n${"a\nb\n".repeat(550)}Y\n`;
    const t = setup({ speed: 20, files: { "big.txt": before } });
    const p = t.host.typeCode({ path: "big.txt", code: after, explanation: "" });
    let checked = false;
    for (let i = 0; i < 60 && !checked; i++) {
      await settle();
      await t.clock.advance(50);
      const frames = t.ui.messages.filter((m) => m.type === "editor_insert" || m.type === "editor_delete");
      if (frames.length > 0) {
        t.router.onUtterance("stop there");
        checked = true;
      }
    }
    await t.run(p);
    const saved = t.io.files.get(at("big.txt"));
    expect([before, after]).toContain(saved);
    // No frame erased more than the edit replaced in one go, and none was a partial erase.
    expect(t.ui.of("editor_delete").length).toBeLessThanOrEqual(1);
  });
});

describe("ToolHost review #3", () => {
  it("a narration that fails ends the edit's stage", async () => {
    const t = setup({ muted: false });
    t.settings.narrateFirst = true;
    t.host = new ToolHost({ workspace: ws, clock: t.clock, gate: t.gate, router: t.router, speech: { speak: () => Promise.reject(new Error("voice broke")) }, ui: t.ui, io: t.io, settings: () => t.settings });
    expect(await t.run(t.host.typeCode({ path: "a.js", code: "x", explanation: "Say it." }))).toBe("ERROR: voice broke");
    expect(t.ui.of("edit_phase").map((m) => m.phase)).toEqual(["card", "narrate", "end"]);
  });
});

describe("ToolHost review addendum (b)", () => {
  it("a 30,000-line rewrite with many hunks opens its chapter quickly (target lines in one pass)", async () => {
    const before = Array.from({ length: 30_000 }, (_, i) => `line ${i} of the file\n`).join("");
    const code = Array.from({ length: 30_000 }, (_, i) => (i % 7 === 0 ? `LINE ${i} changed\n` : `line ${i} of the file\n`)).join("");
    const t = setup({ speed: 0, files: { "huge.txt": before } });
    let openedAt = 0;
    const broadcast = t.ui.broadcast.bind(t.ui);
    t.ui.broadcast = (m) => {
      if (m.type === "edit_chapter") openedAt = performance.now();
      broadcast(m);
    };
    const started = performance.now();
    const p = t.host.typeCode({ path: "huge.txt", code, explanation: "" });
    for (let i = 0; i < 50 && t.ui.of("edit_chapter").length === 0; i++) await settle();
    const opened = openedAt - started;
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ startLine: 1, endLine: 29_996 });
    expect(opened).toBeLessThan(500);
    await t.run(p);
    expect(t.io.files.get(at("huge.txt"))).toBe(code);
  });
});

describe("ToolHost: the navigator takes the wheel (ADR 055)", () => {
  it("a call that would start while the wheel is held never runs, and nothing returns, until hand back: then it is NOT RUN with the report", async () => {
    const t = setup({ files: { "a.js": "one\n" } });
    t.host.holdWheel();
    // Driving: the controller also holds the gate.
    t.gate.pause();
    let result: string | undefined;
    void t.host.typeCode({ path: "a.js", code: "two\n", explanation: "Changing it." }).then((r) => (result = r));
    for (let i = 0; i < 40; i++) {
      await settle();
      await t.clock.advance(100);
    }
    expect(result).toBeUndefined();
    expect(t.ui.of("editor_open")).toHaveLength(0);
    expect(t.ui.of("tool_result")).toHaveLength(0);
    t.host.releaseWheel("NOT RUN: the report");
    t.gate.resume();
    await t.run(Promise.resolve());
    await settle();
    expect(result).toBe("NOT RUN: the report");
    expect(t.io.files.get(at("a.js"))).toBe("one\n");
    expect(t.ui.of("editor_open")).toHaveLength(0);
  });

  it("while handing over (the gate still open) the step in progress finishes and returns; the next one is held", async () => {
    const t = setup({ files: { "a.js": "one\n" } });
    const first = t.host.say({ text: "Hello there." });
    await settle();
    expect(t.host.stepsRunning).toBe(1);
    t.host.holdWheel();
    let settled = false;
    void t.host.whenStepsSettled().then(() => (settled = true));
    let second: string | undefined;
    void t.host.typeCode({ path: "a.js", code: "two\n", explanation: "Changing it." }).then((r) => (second = r));
    expect(await t.run(first)).toBe("said");
    expect(settled).toBe(true);
    expect(t.host.stepsRunning).toBe(0);
    for (let i = 0; i < 20; i++) {
      await settle();
      await t.clock.advance(100);
    }
    expect(second).toBeUndefined();
    expect(t.ui.of("editor_open")).toHaveLength(0);
    // Nothing to report (no change, no note): the held call runs as asked.
    t.host.releaseWheel(null);
    expect(await t.run(new Promise<string>((r) => setTimeout(() => r(""), 0)).then(async () => {
      for (let i = 0; i < 400 && second === undefined; i++) {
        await settle();
        await t.clock.advance(50);
      }
      return second;
    }))).toBe("typed 4 chars into a.js");
  });

  it("with no step running, whenStepsSettled resolves at once", async () => {
    const t = setup();
    let settled = false;
    await t.host.whenStepsSettled().then(() => (settled = true));
    expect(settled).toBe(true);
  });

  it("parallel calls held in one drive: the first gets the report, the others are NOT RUN too", async () => {
    const t = setup();
    t.host.holdWheel();
    const results: string[] = [];
    const calls = [
      t.host.typeCode({ path: "a.js", code: "a\n", explanation: "A." }),
      t.host.typeCode({ path: "b.js", code: "b\n", explanation: "B." }),
      t.host.say({ text: "Both written." }),
    ].map((p) => p.then((r) => results.push(r)));
    await settle();
    t.host.releaseWheel("NOT RUN: the report");
    await t.run(Promise.all(calls));
    expect(results[0]).toBe("NOT RUN: the report");
    expect(results.slice(1).every((r) => r.startsWith("NOT RUN: the navigator took the wheel while this call waited"))).toBe(true);
    expect(t.io.files.size).toBe(0);
  });

  it("a report handed back while the agent thinks goes to its next call; one never taken can be dropped (the turn ended)", async () => {
    const t = setup({ files: { "a.js": "one\n" } });
    t.host.holdWheel();
    t.host.releaseWheel("NOT RUN: the report");
    expect(await t.run(t.host.typeCode({ path: "a.js", code: "two\n", explanation: "Changing it." }))).toBe("NOT RUN: the report");
    // A call asked for after the hand back runs.
    expect(await t.run(t.host.typeCode({ path: "a.js", code: "two\n", explanation: "Changing it." }))).toBe("typed 4 chars into a.js");
    t.host.holdWheel();
    t.host.releaseWheel("NOT RUN: again");
    expect(t.host.dropWheelAnswer()).toBe(true);
    expect(t.host.dropWheelAnswer()).toBe(false);
    expect(await t.run(t.host.say({ text: "Hi." }))).toBe("said");
  });
});

describe("ToolHost: reads and the wheel (ADR 055 review #2)", () => {
  it("counts approved reads until the engine says they ended, and admits none while the wheel is held", async () => {
    const t = setup();
    expect(await t.run(t.host.readGate())).toBe("approved");
    expect(t.host.readsInFlight).toBe(1);
    t.host.readStarted("r1");
    let settled = false;
    void t.host.whenReadsSettled().then(() => (settled = true));
    await settle();
    expect(settled).toBe(false);
    t.host.readEnded("other");
    t.host.readEnded("r1");
    await settle();
    expect(settled).toBe(true);
    expect(t.host.readsInFlight).toBe(0);
    t.host.holdWheel();
    let answer: string | undefined;
    void t.host.readGate().then((a) => (answer = a));
    for (let i = 0; i < 10; i++) {
      await settle();
      await t.clock.advance(100);
    }
    expect(answer).toBeUndefined();
    t.host.releaseWheel(null);
    await t.run(Promise.resolve());
    expect(answer).toBe("approved");
  });

  it("a read whose end never comes stops counting after a bound, and the turn's end clears them", async () => {
    const t = setup();
    await t.run(t.host.readGate());
    let settled = false;
    void t.host.whenReadsSettled().then(() => (settled = true));
    await t.clock.advance(READ_DRAIN_MS + 100);
    await settle();
    expect(settled).toBe(true);
    await t.run(t.host.readGate());
    t.host.clearReads();
    expect(t.host.readsInFlight).toBe(0);
  });
});

describe("ToolHost: the built-in tools, made visible (ADR 057)", () => {
  it("a built-in edit is typed like type_code (only what differs), saved, and answered applied", async () => {
    const t = setup({ files: { "a.js": "one\ntwo\n" } });
    expect(await t.run(t.host.builtinWrite({ kind: "write", path: at("a.js"), content: "one\nTWO\n", intention: "Uppercase two." }))).toBe("applied");
    expect(t.io.files.get(at("a.js"))).toBe("one\nTWO\n");
    expect(t.ui.of("edit_chapter")[0]).toMatchObject({ file: "a.js", title: "Uppercase two." });
    expect(t.ui.of("editor_insert").map((m) => m.text).join("")).toBe("TWO");
    // A new file, by its workspace-relative path.
    expect(await t.run(t.host.builtinWrite({ kind: "write", path: "b.js", content: "b\n", intention: "" }))).toBe("applied");
    expect(t.io.files.get(at("b.js"))).toBe("b\n");
  });

  it("refuses writes outside the workspace and moves, saying why (a delete is a delete_file)", async () => {
    const t = setup({ files: { "a.js": "x" } });
    expect(await t.run(t.host.builtinWrite({ kind: "write", path: "/elsewhere/x.js", content: "y", intention: "" }))).toMatch(/^refused:.*outside the workspace/);
    expect(await t.run(t.host.builtinWrite({ kind: "write", path: "../x.js", content: "y", intention: "" }))).toMatch(/^refused:.*outside the workspace/);
    expect(await t.run(t.host.builtinWrite({ kind: "write", path: "/elsewhere/x.js", content: null, intention: "", deleted: true }))).toMatch(/^refused:.*outside the workspace/);
    expect(await t.run(t.host.builtinWrite({ kind: "write", path: at("a.js"), content: "y", intention: "", moved: true }))).toMatch(/^refused:.*move/i);
    expect(t.io.files.get(at("a.js"))).toBe("x");
  });

  it("a shell command is approved at live, its output mirrored in the terminal, and each file it changed recorded as its own step", async () => {
    const t = setup({ files: { "a.txt": "old\n" } });
    t.gate.pause();
    let answer: string | undefined;
    void t.host.shellGate({ kind: "shell", toolCallId: "s1", command: "printf hi > hello.txt && echo new > a.txt", possiblePaths: [at("hello.txt"), "a.txt", "/etc/passwd"] }).then((a) => (answer = a));
    for (let i = 0; i < 5; i++) {
      await settle();
      await t.clock.advance(100);
    }
    // Held while rewound: not approved, nothing shown.
    expect(answer).toBeUndefined();
    expect(t.ui.of("term_start")).toHaveLength(0);
    t.gate.resume();
    await t.run(Promise.resolve());
    await settle();
    expect(answer).toBe("approved");
    expect(t.ui.of("term_start")).toEqual([{ type: "term_start", id: "s1", command: "printf hi > hello.txt && echo new > a.txt" }]);
    // It holds the player (a rewind waits) until it ends.
    expect(t.gate.inFlight()).toContain("command");
    t.host.shellOutput("s1", "done\n");
    t.host.shellOutput("other", "ignored\n");
    expect(t.ui.of("term_data")).toEqual([{ type: "term_data", id: "s1", data: "done\n" }]);
    t.io.files.set(at("hello.txt"), "hi");
    t.io.files.set(at("a.txt"), "new\n");
    t.host.shellEnded("s1", true);
    await t.run(Promise.resolve());
    await settle();
    expect(t.ui.of("term_exit")).toEqual([{ type: "term_exit", id: "s1", code: 0, timedOut: false, killed: false }]);
    expect(t.ui.of("file_changed").map((m) => [m.path, m.before, m.after])).toEqual([
      ["a.txt", "old\n", "new\n"],
      ["hello.txt", null, "hi"],
    ]);
    expect(t.ui.of("file_changed")[0]!.title).toBe("Changed by `printf hi > hello.txt && echo new > a.txt`");
    expect(t.gate.inFlight()).toEqual([]);
  });

  it("a shell command is not approved while the navigator has the wheel; a turn's end releases one never ended", async () => {
    const t = setup();
    t.host.holdWheel();
    let answer: string | undefined;
    void t.host.shellGate({ kind: "shell", toolCallId: "s2", command: "ls", possiblePaths: [] }).then((a) => (answer = a));
    for (let i = 0; i < 5; i++) {
      await settle();
      await t.clock.advance(100);
    }
    expect(answer).toBeUndefined();
    t.host.releaseWheel(null);
    await t.run(Promise.resolve());
    await settle();
    expect(answer).toBe("approved");
    expect(t.gate.inFlight()).toContain("command");
    t.host.endShells();
    await t.run(Promise.resolve());
    await settle();
    expect(t.gate.inFlight()).toEqual([]);
  });
});
