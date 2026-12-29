import { describe, expect, it } from "vitest";
import { PairController, type PairVoice } from "../../controller";
import type { PairAgentHandlers, PairPilotPort, PairSendRequest, PairTileConfig } from "../../types";
import { ManualClock, flush } from "../../__tests__/fake-clock";
import { LINE_REFUSED } from "../comments";
import type { Finding, PostComment, PrReviewPort, ReviewConfig, ReviewFile, ReviewRun } from "../types";

const BEFORE = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n";
const AFTER = BEFORE.replace("two\n", "TWO and more\n").replace("nine\n", "nine\nnine and a half\n");
const base = { oldPath: null, binary: false, tooBig: false, generated: false };
const FILES: ReviewFile[] = [
  { ...base, path: "a.ts", status: "modified", before: BEFORE, after: AFTER },
  { ...base, path: "package-lock.json", status: "modified", before: "{}\n", after: "{ 1 }\n" },
  { ...base, path: "old.ts", status: "deleted", before: "gone\n", after: null },
];
const finding = (id: string, over: Partial<Finding> = {}): Finding => ({ id, title: `Problem ${id}`, path: "a.ts", startLine: 2, endLine: 2, severity: "low", problem: "It breaks.", suggestion: "Fix it.", foundBy: ["gpt"], ...over });

class ReviewStub implements PrReviewPort {
  runs = 0;
  ended = 0;
  state: ReviewRun = { status: "running", error: null };
  found: Finding[] = [];
  posted: PostComment[] = [];
  postError: string | null = null;
  notify: (() => void) | null = null;
  watched = async () => [];
  changes = async () => FILES;
  text = async () => ({ title: "Better", description: "Why.", comments: [{ author: "Ana", path: "a.ts", line: 2, text: "Hm" }] });
  history = async () => "abc first";
  async startRun() {
    this.runs++;
  }
  run = async () => this.state;
  onRunChanged(_t: string, h: () => void) {
    this.notify = h;
    return () => (this.notify = null);
  }
  async tourEnded() {
    this.ended++;
  }
  async findings() {
    if (this.ended === 0) throw new Error("The tour hasn't ended.");
    return this.found;
  }
  async post(_r: string, _t: unknown, c: PostComment) {
    if (this.postError) throw new Error(this.postError);
    this.posted.push(c);
    return "https://pr/1";
  }
}

const target = { provider: "ado" as const, prId: 7, url: "https://pr", title: "Better", author: "Ana", base: "b".repeat(40), head: "a".repeat(40) };

function setup(over: Partial<ReviewConfig> = {}) {
  const sends: PairSendRequest[] = [];
  let handlers: PairAgentHandlers | null = null;
  let cli: ((r: { requestId: string; cmd: string; params: Record<string, unknown> }) => Promise<unknown>) | null = null;
  const commands: string[] = [];
  const writes: string[] = [];
  const port = {
    listModels: async () => [],
    connect: (_t: string, h: PairAgentHandlers) => ((handlers = h), () => (handlers = null)),
    send: async (_t: string, r: PairSendRequest) => (sends.push(r), { sessionId: "s1" }),
    abort: async () => 1,
    close: async () => {},
    readFile: async (_r: string, p: string) => (p === "/ws/a.ts" ? { content: AFTER, hash: "h" } : null),
    commitFile: async (_r: string, p: string) => (writes.push(p), "committed" as const),
    deletePath: async (_r: string, p: string) => (writes.push(p), null),
    cancelOp: async () => {},
    listFiles: async () => [],
    snapshot: async () => ({}),
    runCommand: async (_t: string, r: { command: string }) => (commands.push(r.command), { code: 0, output: "ok", timedOut: false, killed: false }),
    killCommand: async () => {},
    onCliRequest: (_t: string, h: (r: { requestId: string; cmd: string; params: Record<string, unknown> }) => Promise<unknown>) => ((cli = h), () => (cli = null)),
    release: async () => null,
    onSwitchRequest: () => () => {},
  } as unknown as PairPilotPort;
  const clock = new ManualClock();
  const review = new ReviewStub();
  const persisted: PairTileConfig[] = [];
  const inserts: string[] = [];
  const v: PairVoice = { speak: async () => {}, pause() {}, resume() {}, cancel() {}, setMuted() {} };
  const c = new PairController({
    tileId: "t1", workspace: "/ws", port, voice: v, clock, rng: () => 0.5, prReview: review,
    initial: { review: { target, background: true, models: { gpt: "g", claude: "c" }, ...over } },
    onPersist: (cfg) => persisted.push(structuredClone(cfg)),
    trace: (e) => e.type === "editor_insert" && inserts.push(e.text),
  });
  c.connect();
  const run = async (done: () => boolean) => {
    for (let i = 0; i < 2000 && !done(); i++) {
      await flush();
      await clock.advance(50);
    }
    expect(done()).toBe(true);
  };
  /** Starts a tool call; `out.v` is its result once it has one. */
  const begin = (name: string, args: Record<string, unknown> = {}) => {
    const out: { v: string | null } = { v: null };
    void handlers!.onToolCall({ callId: `${name}${Math.random()}`, name, args }).then((r) => (out.v = r));
    return out;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const out = begin(name, args);
    await run(() => out.v !== null);
    return out.v!;
  };
  const waiting = () => run(() => c.snapshot().waitingQuestion !== null);
  const plan = { say: "Here is the plan.", chapters: [{ title: "The change", key: ["f1", "f2"], routine: ["f3"] }], left_out: "" };
  const started = async () => {
    await run(() => sends.length > 0);
    const p = begin("propose_tour", plan);
    await waiting();
    c.review!.startTour();
    await run(() => p.v !== null);
    return p.v!;
  };
  const toured = async () => {
    await started();
    await tool("show_changes", { ids: ["f1", "f2", "f3"], kind: "routine", explanation: "All." });
    await tool("finish_tour");
    handlers!.onEvent({ kind: "idle", aborted: false });
    await flush();
  };
  const idle = () => handlers!.onEvent({ kind: "idle", aborted: false });
  return { c, sends, clock, review, persisted, inserts, commands, writes, run, begin, tool, waiting, plan, started, toured, idle, cli: (cmd: string, params: Record<string, unknown> = {}) => cli!({ requestId: "1", cmd, params }) as Promise<{ review?: Record<string, unknown> }>, gate: (request: never) => handlers!.onGate!({ callId: "g", request }) };
}

describe("ReviewSession: the tour", () => {
  it("starts by itself, once, with the background review beside it", async () => {
    const t = setup();
    await t.run(() => t.sends.length > 0);
    expect(t.sends[0]).toMatchObject({ review: true, sessionId: null });
    expect(t.sends[0]!.prompt).toContain('PR 7, "Better"');
    expect(t.review.runs).toBe(1);
    expect(t.c.snapshot().review).toMatchObject({ phase: "tour", loading: false });
    // Reopened (a restart), it doesn't start again.
    const again = setup(t.persisted[t.persisted.length - 1]!.review);
    await flush();
    await again.clock.advance(100);
    expect(again.sends).toEqual([]);
    expect(again.review.runs).toBe(0);
  });

  it("runs no background review when it is off", async () => {
    const t = setup({ background: false });
    await t.run(() => t.sends.length > 0);
    expect(t.review.runs).toBe(0);
    await t.toured();
    expect(t.c.snapshot().review!.phase).toBe("done");
  });

  it("shows nothing until you start the proposed plan", async () => {
    const t = setup();
    await t.run(() => t.sends.length > 0);
    expect(await t.tool("show_changes", { ids: ["f1"], explanation: "x" })).toMatch(/^ERROR: the user hasn't started/);
    const p = t.begin("propose_tour", t.plan);
    await t.waiting();
    // The generated file is never a key change, whatever the agent said.
    expect(t.c.snapshot().review!.plan).toMatchObject({ accepted: false, chapters: [{ key: ["f1.1", "f1.2"], routine: ["f2.1", "f3.1"] }] });
    t.c.review!.resizeTour("shorter");
    await t.run(() => p.v !== null);
    expect(p.v).toContain('"Make the tour shorter."');
    expect(t.c.snapshot().review!.plan!.accepted).toBe(false);
  });

  it("refuses a plan with unknown or repeated changes", async () => {
    const t = setup();
    await t.run(() => t.sends.length > 0);
    expect(await t.tool("propose_tour", { chapters: [{ title: "x", key: ["f9"] }] })).toMatch(/no such changes: f9/);
    expect(await t.tool("propose_tour", { chapters: [{ title: "x", key: ["f1"], routine: ["f1.1"] }] })).toMatch(/in two places: f1.1/);
  });

  it("types key changes from git's own text, and shows routine and generated ones at once", async () => {
    const t = setup();
    await t.started();
    expect(await t.tool("show_changes", { ids: ["f1.1"], kind: "key", explanation: "The point.", title: "Say more" })).toMatch(/2 of \d+ changed lines/);
    expect(t.inserts.join("")).toContain("TWO");
    expect(t.c.snapshot().liveDoc!.content).toBe(BEFORE.replace("two\n", "TWO and more\n"));
    t.inserts.length = 0;
    await t.tool("show_changes", { ids: ["f1.2", "f2", "f3"], kind: "routine", explanation: "The rest." });
    await t.tool("show_changes", { ids: ["f2"], kind: "key", explanation: "x" });
    expect(t.inserts).toEqual([]);
    expect(t.c.timeline.fileAt("a.ts", t.c.timeline.now())).toBe(AFTER);
    expect(t.c.timeline.versionAt("old.ts", t.c.timeline.now())).toEqual({ state: "absent" });
    expect(t.c.timeline.baselineFor("a.ts", t.c.timeline.now(), "session")).toBe(BEFORE);
    expect(t.c.snapshot().review!.coverage).toMatchObject({ skipped: [] });
    expect(t.writes).toEqual([]);
  });

  it("an interruption stops the typing there, and the next show_changes types the rest", async () => {
    const t = setup();
    await t.started();
    const p = t.begin("show_changes", { ids: ["f1.1"], kind: "key", explanation: "The point." });
    await t.run(() => t.inserts.length > 2);
    t.c.submit("why?");
    await t.run(() => p.v !== null);
    expect(p.v).toMatch(/INTERRUPTED .*"why\?".*NOT finished.*show_changes.*\["f1\.1"\]/);
    const partial = t.c.snapshot().liveDoc!.content;
    expect(partial).not.toContain("TWO and more");
    expect(partial).not.toBe(BEFORE);
    expect(t.c.snapshot().unfinished).toEqual(["a.ts"]);
    expect(t.c.snapshot().review!.coverage!.shownChanges).toBe(0);
    // Even called routine, or left out of the next step, it is typed from where it stopped.
    const before = t.inserts.length;
    const cut = t.c.timeline.now();
    expect(await t.tool("show_changes", { ids: ["f1.2"], kind: "routine", explanation: "Going on." })).toMatch(/^Shown: f1\.1, f1\.2/);
    expect(t.inserts.length).toBeGreaterThan(before);
    expect(t.inserts.join("")).toHaveLength("TWO and more".length + "nine and a half\n".length);
    expect(t.c.snapshot().liveDoc!.content).toBe(AFTER);
    expect(t.c.snapshot().unfinished).toEqual([]);
    expect(t.c.snapshot().review!.coverage!.shownChanges).toBe(2);
    // Rewinding shows both halves being typed.
    expect(t.c.timeline.fileAt("a.ts", cut)).toBe(partial);
  });

  it("a Stop while the rest is typed goes back to where the interruption left it", async () => {
    const t = setup();
    await t.started();
    const p = t.begin("show_changes", { ids: ["f1.1"], kind: "key", explanation: "The point." });
    await t.run(() => t.inserts.length > 2);
    t.c.submit("why?");
    await t.run(() => p.v !== null);
    const partial = t.c.snapshot().liveDoc!.content;
    const typed = t.inserts.length;
    t.begin("show_changes", { ids: ["f1.1"], kind: "key", explanation: "Going on." });
    await t.run(() => t.inserts.length > typed);
    void t.c.stop();
    await t.run(() => !t.c.snapshot().turnActive);
    for (let i = 0; i < 20; i++) { await flush(); await t.clock.advance(50); }
    expect(t.c.snapshot().liveDoc!.content).toBe(partial);
    expect(t.c.snapshot().review!.coverage!.shownChanges).toBe(0);
  });

  it("an interruption before the typing leaves the change to be shown again", async () => {
    const t = setup();
    await t.started();
    t.c.submit("wait");
    expect(await t.tool("show_changes", { ids: ["f1.1"], kind: "key", explanation: "The point." })).toMatch(/INTERRUPTED .*NOT finished.*\["f1\.1"\]/);
    expect(t.c.snapshot().unfinished).toEqual([]);
    expect(await t.tool("show_changes", { ids: ["f1.1"], kind: "key", explanation: "The point." })).toMatch(/^Shown: f1\.1/);
  });

  it("a Stop while typing takes the change back", async () => {
    const t = setup();
    await t.started();
    t.begin("show_changes", { ids: ["f1.1"], kind: "key", explanation: "The point." });
    await t.run(() => t.inserts.length > 2);
    void t.c.stop();
    await t.run(() => !t.c.snapshot().turnActive);
    expect(t.c.snapshot().review!.coverage!.shownChanges).toBe(0);
    t.c.review!.resumeTour();
    await t.run(() => t.sends.length === 2);
    expect(t.sends[1]!.prompt).toContain("Already shown: nothing");
  });

  it("ends only once the plan was shown, and lists what was skipped", async () => {
    const t = setup();
    await t.run(() => t.sends.length > 0);
    const p = t.begin("propose_tour", { chapters: [{ title: "x", key: ["f1.1"] }] });
    await t.waiting();
    t.c.submit("start");
    await t.run(() => p.v !== null);
    expect(await t.tool("finish_tour")).toMatch(/weren't all shown: f1.1/);
    await t.tool("show_changes", { ids: ["f1.1"], kind: "routine", explanation: "x" });
    expect(await t.tool("finish_tour")).toMatch(/^The tour is over/);
    expect(t.c.snapshot().review!.coverage!.skipped.map((s) => s.path)).toEqual(["a.ts", "package-lock.json", "old.ts"]);
    expect(t.review.ended).toBe(1);
  });

  it("has no wheel, no writing tools and no built-in shell", async () => {
    const t = setup();
    await t.run(() => t.sends.length > 0);
    t.c.takeWheel();
    expect(t.c.snapshot().wheel.state).toBe("agent");
    for (const name of ["type_code", "replace_code", "delete_file", "create_board"]) expect(await t.tool(name, { path: "a.ts", code: "x" })).toMatch(/^ERROR: .*isn't available/);
    expect(await t.gate({ kind: "shell", command: "ls", possiblePaths: [] } as never)).toBe("denied");
    expect(await t.gate({ kind: "write", path: "a.ts", content: "x", intention: "" } as never)).toBe("denied");
    expect(await t.gate({ kind: "read", path: "a.ts" } as never)).toBe("approved");
  });

  it("runs a command only when you press Run", async () => {
    const t = setup();
    await t.started();
    const no = t.begin("run_command", { command: "npm test", explanation: "Shall I?" });
    await t.waiting();
    expect(t.c.snapshot().review!.command).toBe("npm test");
    t.c.submit("yes");
    await t.run(() => no.v !== null);
    expect(no.v).toMatch(/^NOT RUN/);
    expect(t.commands).toEqual([]);
    const yes = t.begin("run_command", { command: "npm test", explanation: "Shall I?" });
    await t.waiting();
    t.c.review!.answerCommand(true);
    await t.run(() => yes.v !== null);
    expect(yes.v).toContain("exit code 0");
    expect(t.commands).toEqual(["npm test"]);
    expect(await t.tool("run_command", { command: "git checkout ." })).toMatch(/^REFUSED/);
  });

  it("answers questions about the PR, its changes and history", async () => {
    const t = setup();
    await t.run(() => t.sends.length > 0);
    expect(await t.tool("read_pr")).toContain("- Ana on a.ts:2: Hm");
    expect(await t.tool("list_changes")).toContain("f2 package-lock.json · modified · generated");
    expect(await t.tool("read_changes", { ids: ["f1.1"] })).toBe("f1.1 a.ts\n-two\n+TWO and more");
    expect(await t.tool("git_history", { action: "log" })).toBe("abc first");
    expect(await t.tool("git_history", { action: "push" })).toMatch(/^ERROR/);
  });
});

describe("ReviewSession: the findings", () => {
  it("says nothing of the findings before the tour ends", async () => {
    const t = setup();
    t.review.state = { status: "ready", error: null };
    t.review.found = [finding("r1")];
    await t.started();
    await t.c.review!.startFindings();
    expect(t.c.snapshot().review!.findings).toEqual([]);
    expect(t.c.snapshot().review!.phase).toBe("tour");
    expect(t.sends.map((s) => s.prompt).join()).not.toContain("Problem r1");
  });

  it("goes through them most serious first, and waits for your decision on each", async () => {
    const t = setup();
    await t.toured();
    expect(t.c.snapshot().review!.run.status).toBe("running");
    t.review.found = [finding("r1"), finding("r2", { severity: "critical", foundBy: ["gpt", "claude"] })];
    t.review.state = { status: "ready", error: null };
    t.review.notify!();
    await flush();
    await t.c.review!.startFindings();
    expect(t.c.snapshot().review!.findings.map((f) => f.id)).toEqual(["r2", "r1"]);
    expect(t.sends[1]!.prompt).toContain('"id": "r2"');

    const first = t.begin("show_finding", { id: "r2", verdict: "confirmed", reason: "I see it.", explanation: "Two is wrong.", comment: "This breaks." });
    await t.waiting();
    expect(t.c.snapshot().review!.current).toBe("r2");
    expect(t.c.snapshot().view.focus).toEqual({ path: "a.ts", startLine: 2, endLine: 2 });
    expect(await t.tool("finish_findings").catch(String)).toMatch(/not gone through yet: r2, r1/);
    t.c.submit("are you sure?");
    await t.run(() => first.v !== null);
    expect(first.v).toMatch(/hasn't decided yet.*are you sure\?/);

    const again = t.begin("show_finding", { id: "r2" });
    await t.waiting();
    t.c.review!.decide("r2", "comment", "This breaks on empty input.");
    await t.run(() => again.v !== null);
    expect(again.v).toBe("The user decided on r2. Go on with r1.");

    expect(await t.tool("show_finding", { id: "r1", explanation: "x" })).toMatch(/verdict must be/);
    const second = t.begin("show_finding", { id: "r1", verdict: "doubted", reason: "It's handled.", explanation: "I doubt it." });
    await t.waiting();
    t.c.review!.decide("r1", "dismissed");
    await t.run(() => second.v !== null);
    expect(await t.tool("finish_findings")).toMatch(/1 comment in their list/);
    expect(t.c.snapshot().review).toMatchObject({ phase: "done", findings: [{ verdict: "confirmed" }, { verdict: "doubted", reason: "It's handled.", decision: "dismissed" }] });
  });

  it("a failed review leaves the tour alone and can run again", async () => {
    const t = setup();
    t.review.state = { status: "failed", error: "No model." };
    await t.toured();
    expect(t.c.snapshot().review!.run).toEqual({ status: "failed", error: "No model." });
    await t.c.review!.startRun();
    expect(t.review.runs).toBe(2);
    expect(t.c.snapshot().review!.run.status).toBe("running");
  });
});

describe("ReviewSession: comments", () => {
  it("posts only what you approved, with exactly that text; an edit needs approving again", async () => {
    const t = setup();
    await t.toured();
    const r = t.c.review!;
    r.addNote({ path: "a.ts", displayed: AFTER, startLine: 2, endLine: 2, text: "Why more?" });
    r.addNote({ path: "a.ts", displayed: BEFORE, startLine: 2, endLine: 2, text: "This was fine." });
    const [a, b] = t.c.snapshot().review!.comments;
    expect(b).toMatchObject({ side: "old", startLine: 2 });
    await r.postApproved();
    expect(t.review.posted).toEqual([]);
    r.approve(a!.id, true);
    r.editComment(a!.id, "Why so much more?");
    await r.postApproved();
    expect(t.review.posted).toEqual([]);
    r.approve(a!.id, true);
    await r.postApproved();
    await r.postApproved();
    expect(t.review.posted).toEqual([{ path: "a.ts", side: "new", startLine: 2, endLine: 2, placement: "line", text: "Why so much more?" }]);
    expect(t.c.snapshot().review!.comments[0]).toMatchObject({ status: "posted", url: "https://pr/1" });
    r.editComment(a!.id, "Changed");
    expect(t.c.snapshot().review!.comments[0]!.text).toBe("Why so much more?");
  });

  it("nothing is posted during the first tour", async () => {
    const t = setup();
    await t.started();
    const r = t.c.review!;
    r.addNote({ path: "a.ts", displayed: AFTER, startLine: 2, endLine: 2, text: "x" });
    r.approve("c1", true);
    await r.postApproved();
    expect(t.review.posted).toEqual([]);
  });

  it("on GitHub, a line outside the diff goes on the file, and says so in the text you approve", async () => {
    const t = setup({ target: { ...target, provider: "github" } });
    await t.toured();
    const r = t.c.review!;
    r.addNote({ path: "a.ts", displayed: AFTER, startLine: 2, endLine: 2, text: "In." });
    r.addNote({ path: "a.ts", displayed: AFTER, startLine: 6, endLine: 6, text: "Out." });
    r.addNote({ path: "z.ts", displayed: "1\n2\n", startLine: 1, endLine: 2, text: "Elsewhere." });
    expect(t.c.snapshot().review!.comments.map((c) => [c.placement, c.text])).toEqual([["line", "In."], ["file", "Line 6: Out."], ["pr", "`z.ts`, lines 1–2: Elsewhere."]]);
    // GitHub refuses the line after all: the new text needs your approval.
    r.approve("c1", true);
    t.review.postError = `${LINE_REFUSED}: no`;
    await r.postApproved();
    expect(t.c.snapshot().review!.comments[0]).toMatchObject({ placement: "file", text: "Line 2: In.", approved: false, status: "draft" });
  });

  it("a comment being posted when the app closed is never posted again by itself", () => {
    const comment = { id: "c1", findingId: null, path: "a.ts", side: "new" as const, startLine: 2, endLine: 2, text: "x", placement: "line" as const, approved: true, status: "posting" as const, error: null, url: null };
    const t = setup({ state: { phase: "done", plan: null, shown: [], findings: [], comments: [comment] } });
    expect(t.c.snapshot().review!.comments[0]).toMatchObject({ status: "failed", approved: false });
  });
});

describe("ReviewSession: refusals the narrator can act on", () => {
  it.each([
    ["read_changes", { ids: ["f9"] }, /no such changes: f9/],
    ["read_changes", {}, /give some ids/],
    ["show_changes", { ids: ["zz"], explanation: "x" }, /no such changes: zz/],
    ["show_changes", { ids: [], explanation: "x" }, /give some ids/],
    ["show_changes", { ids: ["f1"] }, /explanation is empty/],
    ["propose_tour", { chapters: [{ title: "x" }] }, /the tour has started/],
    ["show_finding", { id: "r1" }, /findings tour hasn't started/],
    ["finish_findings", {}, /findings tour hasn't started/],
    ["run_command", {}, /command is empty/],
    ["git_history", { action: "show" }, /show needs rev/],
    ["git_history", { action: "blame" }, /blame needs path/],
    ["show_file", { path: "../x" }, /^ERROR/],
  ])("%s %j", async (name, args, expected) => {
    const t = setup();
    await t.started();
    expect(await t.tool(name, args)).toMatch(expected);
  });

  it("a plan needs chapters with titles, and nothing ends before it starts", async () => {
    const t = setup();
    await t.run(() => t.sends.length > 0);
    expect(await t.tool("finish_tour")).toMatch(/hasn't started the tour/);
    expect(await t.tool("propose_tour", { chapters: [] })).toMatch(/at least one chapter/);
    expect(await t.tool("propose_tour", { chapters: [{ key: ["f1"] }] })).toMatch(/needs a title/);
  });

  it("after the tour there is nothing more to propose or finish, but questions still work", async () => {
    const t = setup();
    await t.toured();
    expect(await t.tool("propose_tour", t.plan)).toMatch(/the tour is over/);
    expect(await t.tool("finish_tour")).toMatch(/over already/);
    expect(await t.tool("show_file", { path: "a.ts", start_line: 2, explanation: "Here." })).toBe("showing a.ts line 2");
    expect(await t.tool("git_history", { action: "blame", path: "a.ts", start_line: 1 })).toBe("abc first");
    expect(await t.tool("git_history", { action: "show", rev: "HEAD", path: "a.ts" })).toBe("abc first");
  });

  it("a finding in a file outside the PR, or gone, is still shown; one decided or unknown isn't", async () => {
    const t = setup();
    t.review.state = { status: "ready", error: null };
    t.review.found = [finding("r1", { path: "gone.ts" })];
    await t.toured();
    await t.c.review!.startFindings();
    expect(await t.tool("show_finding", { id: "r9" })).toMatch(/no such finding/);
    expect(await t.tool("show_finding", { id: "r1", verdict: "confirmed" })).toMatch(/explanation is empty/);
    const shown = t.begin("show_finding", { id: "r1", verdict: "confirmed", explanation: "Look." });
    await t.waiting();
    // Without a draft, the finding's own words are one.
    t.c.review!.decide("r1", "comment");
    await t.run(() => shown.v !== null);
    expect(shown.v).toMatch(/That was the last one/);
    expect(t.c.snapshot().review!.comments[0]!.text).toBe("It breaks.\n\nFix it.");
    expect(await t.tool("show_finding", { id: "r1" })).toMatch(/already decided/);
    // Dismissed after all: its comment goes too.
    t.c.review!.decide("r1", "dismissed");
    expect(t.c.snapshot().review!.comments).toEqual([]);
    t.c.review!.decide("nope", "dismissed");
  });

  it("an interruption while a finding is explained asks for it again", async () => {
    const t = setup();
    t.review.state = { status: "ready", error: null };
    t.review.found = [finding("r1")];
    await t.toured();
    await t.c.review!.startFindings();
    t.c.submit("wait");
    expect(await t.tool("show_finding", { id: "r1", verdict: "confirmed", explanation: "Look." })).toMatch(/^INTERRUPTED .*call show_finding for r1 again/);
    expect(t.c.snapshot().review!.current).toBeNull();
  });

  it("no findings is said, not skipped", async () => {
    const t = setup();
    t.review.state = { status: "ready", error: null };
    await t.toured();
    await t.c.review!.startFindings();
    expect(t.sends[1]!.prompt).toContain("found nothing to report");
    expect(await t.tool("finish_findings")).toMatch(/kept no comments/);
  });
});

describe("ReviewSession: when something fails", () => {
  it("says why the PR couldn't be read, and reads it again", async () => {
    const t = setup();
    // The first read already went out; a second one that fails replaces it.
    const good = t.review.changes;
    t.review.changes = async () => { throw new Error("bad object"); };
    await t.c.review!.open();
    expect(t.c.snapshot().review!.loadError).toBe("bad object");
    t.review.changes = async () => [];
    await t.c.review!.open();
    expect(t.c.snapshot().review!.loadError).toMatch(/no changes/);
    t.review.changes = good;
    await t.c.review!.open();
    expect(t.c.snapshot().review).toMatchObject({ loadError: null, phase: "tour" });
  });

  it("a review that can't start, or be asked about, is failed; its findings too", async () => {
    const t = setup();
    t.review.startRun = async () => { throw new Error("No skill."); };
    await t.c.review!.startRun();
    expect(t.c.snapshot().review!.run).toEqual({ status: "failed", error: "No skill." });
    t.review.state = { status: "ready", error: null };
    await t.toured();
    t.review.findings = async () => { throw new Error("Gone."); };
    await t.c.review!.startFindings();
    expect(t.c.snapshot().review).toMatchObject({ phase: "toured", run: { status: "failed", error: "Gone." } });
    t.review.run = async () => { throw new Error("No database."); };
    t.review.notify!();
    await flush();
    expect(t.c.snapshot().review!.run.error).toBe("No database.");
  });

  it("a comment that couldn't be posted says why and needs your approval again", async () => {
    const t = setup();
    await t.toured();
    const r = t.c.review!;
    r.addNote({ path: "a.ts", displayed: AFTER, startLine: 2, endLine: 2, text: "Hm" });
    r.addNote({ path: "a.ts", displayed: AFTER, startLine: 2, endLine: 2, text: "  " });
    r.approve("c1", true);
    t.review.postError = "Access denied.";
    await r.postApproved();
    expect(t.c.snapshot().review!.comments).toMatchObject([{ status: "failed", approved: false, error: "Access denied." }]);
    r.removeComment("c1");
    r.removeComment("c1");
    expect(t.c.snapshot().review!.comments).toEqual([]);
  });

  it("ending the tour yourself stops the agent; the findings tour can go on after a stop", async () => {
    const t = setup();
    t.review.state = { status: "ready", error: null };
    t.review.found = [finding("r1")];
    await t.started();
    await t.c.review!.endTour();
    await t.run(() => t.c.snapshot().review!.run.status === "ready");
    expect(t.c.snapshot()).toMatchObject({ turnActive: false, review: { phase: "toured" } });
    await t.c.review!.startFindings();
    t.idle();
    await flush();
    t.c.review!.resumeTour();
    await t.run(() => t.sends.length === 3);
    expect(t.sends[2]!.prompt).toContain('"id": "r1"');
  });
});

describe("pair.review and pair.status", () => {
  it("press the tile's buttons, and never tell of findings early or post", async () => {
    const t = setup();
    t.review.state = { status: "ready", error: null };
    t.review.found = [finding("r1"), finding("r2")];
    await t.run(() => t.sends.length > 0);
    const p = t.begin("propose_tour", t.plan);
    await t.waiting();
    await expect(t.cli("pair.review", { action: "findings" })).rejects.toMatchObject({ code: "NOT_READY" });
    await t.cli("pair.review", { action: "shorter" });
    await t.run(() => p.v !== null);
    const again = t.begin("propose_tour", t.plan);
    await t.waiting();
    const status = await t.cli("pair.review", { action: "start" });
    await t.run(() => again.v !== null);
    expect(status.review).toMatchObject({ pr: 7, phase: "tour", total_lines: 6, findings: [], background: "ready" });
    await t.cli("pair.review", { action: "end-tour" });
    await t.cli("pair.review", { action: "findings" });
    await t.cli("pair.review", { action: "comment", id: "r1", text: "Mine." });
    const { review } = await t.cli("pair.review", { action: "dismiss", id: "r2" });
    expect(review).toMatchObject({ findings: [{ id: "r1", decision: "comment" }, { id: "r2", decision: "dismissed" }], comments: [{ text: "Mine.", approved: false }] });
    await t.cli("pair.review", { action: "retry" });
    for (const params of [{ action: "post" }, { action: "comment", id: "r9" }]) await expect(t.cli("pair.review", params)).rejects.toMatchObject({ code: "BAD_PARAMS" });
    await expect(t.cli("pair.wheel", { action: "take" })).rejects.toThrow("no wheel in a review");
    expect(t.review.posted).toEqual([]);
  });
});
