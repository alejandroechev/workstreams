import { describe, expect, it } from "vitest";
import { defaultConfig, type FeatureRunConfig } from "../../domain/feature-runs";
import { MemoryBackend } from "../memory-backend";

const settle = () => new Promise((r) => setTimeout(r, 0));
async function until(check: () => boolean | Promise<boolean>, tries = 200) {
  for (let i = 0; i < tries; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out");
}

async function setup() {
  const backend = new MemoryBackend();
  backend.featureRunFakeDelayForTests(0);
  const project = await backend.createProject("repo", "/repo", "#fff");
  const ws = await backend.createWorkstream("workstreams", "/repo", { projectId: project.id, workstreamType: "base_repo" });
  const plan = await backend.createTile(ws.id, "plan", "Plan", "{}");
  return { backend, ws, plan };
}

const config = (over: Partial<FeatureRunConfig> = {}): FeatureRunConfig => ({
  ...defaultConfig(), idea: "Add a CONTRIBUTING.md", name: "demo-run",
  gates: { grill: false, acceptance: false, plan: false, ship: false }, ...over,
});

const gate = async (backend: MemoryBackend, id: string) => (await backend.getFeatureRun(id)).run.engine.gate!.id;
const execution = async (backend: MemoryBackend, id: string) => (await backend.getFeatureRun(id)).run.engine.execution!;

describe("memory feature runs", () => {
  it("a new-worktree run gets a branch, a worktree and a child workstream with a Plan tile and Repo Explorer", async () => {
    const { backend, ws, plan } = await setup();
    const run = await backend.startFeatureRun(ws.id, plan.id, config({ gates: { grill: true, acceptance: false, plan: false, ship: false } }));
    expect(run.branch).toBe("feature/demo-run");
    expect(backend.featureRunWorktreesForTests()).toEqual([{ branch: "feature/demo-run", path: run.directory }]);
    const child = (await backend.listWorkstreams()).find((w) => w.id === run.childWorkstreamId)!;
    expect(child.name).toBe("feature: demo-run");
    const tiles = await backend.listTiles(child.id);
    expect(tiles.map((t) => t.tile_type)).toEqual(["plan", "file_explorer"]);
    expect(JSON.parse(tiles[0].config_json)).toEqual({ featureRunId: run.id });
    await until(async () => (await backend.getFeatureRun(run.id)).run.status === "waiting");
    const detail = await backend.getFeatureRun(run.id);
    expect(detail.run.engine.gate?.kind).toBe("grill");
    // The grill is in the run's session for Answer mode.
    const features = await backend.listSessionFeatures(run.sessionId);
    expect(features.features[0]).toMatchObject({ name: "demo-run", hasGrillMe: true });
    // Inbox item and phone message.
    const inbox = (await backend.getPrInbox()).agent_messages ?? [];
    expect(inbox.filter((m) => m.level === "needs-you")).toHaveLength(1);
    const threads = await backend.companionListSessions();
    expect(threads.find((t) => t.tileId === `feature-run:${run.id}`)?.prompt).toBe("Feature run: demo-run");
    await backend.featureRunApprove(run.id, await gate(backend, run.id));
    await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
    expect(backend.featureRunSpawnsForTests(run.id).map((s) => s.stage)).toEqual(["grill", "plan", "implement", "review", "validate"]);
  });

  it("runs in this workstream's folder, refuses a worktree for a plain workstream, and reports dirtiness", async () => {
    const { backend, ws } = await setup();
    backend.setDirtyForTests("/repo", true);
    expect(await backend.featureRunWorkspace(ws.id)).toMatchObject({ directory: "/repo", isWorktree: false, hasRepo: true, dirty: true });
    const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
    expect(run.childWorkstreamId).toBeNull();
    expect(run.directory).toBe("/repo");
    await expect(backend.startFeatureRun(ws.id, null, config({ name: "x", where: "worktree" }))).rejects.toThrow("isn't a worktree");
    await expect(backend.startFeatureRun(ws.id, null, config({ name: "Bad Name" }))).rejects.toThrow("lowercase");
    expect((await backend.listFeatureRuns(ws.id)).map((r) => r.id)).toEqual([run.id]);
  });

  it("the fake Copilot replays crashes, questions, hangs and failing event prompts; kill and actions move the run", async () => {
    const { backend, ws } = await setup();
    backend.featureRunFakeScriptForTests([
      { stage: "implement", outcome: "crash", times: 2 },
      { eventId: "push", outcome: "crash" },
      { stage: "grill", outcome: "needs_input", text: "NEEDS INPUT: Which?", times: 1 },
    ]);
    const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder", events: [
      { id: "notify-fail", when: "run:fail", text: "Tell me." },
      { id: "push", when: "run:finish", text: "Push." },
      { id: "apk", when: "event:push", text: "Build." },
    ] }));
    await until(async () => (await backend.getFeatureRun(run.id)).run.engine.gate?.kind === "question");
    await backend.featureRunAnswer(run.id, "Reuse it", await gate(backend, run.id));
    await until(async () => (await backend.getFeatureRun(run.id)).run.status === "failed");
    let spawns = backend.featureRunSpawnsForTests(run.id);
    expect(spawns.filter((s) => s.stage === "implement" && s.kind === "turn")).toHaveLength(2);
    expect(spawns.filter((s) => s.eventId === "notify-fail")).toHaveLength(1);
    expect(spawns[1].prompt).toContain("Reuse it");
    expect(spawns[0].args).toContain(`--session-id=${run.sessionId}`);
    expect(spawns[1].args).toContain(`--resume=${run.sessionId}`);
    await backend.featureRunResume(run.id, "Use the smaller fixture", await gate(backend, run.id));
    // A failing "when the run finishes" prompt stops at a failure gate; its chain doesn't run.
    await until(async () => (await backend.getFeatureRun(run.id)).run.status === "failed");
    spawns = backend.featureRunSpawnsForTests(run.id);
    expect(spawns.some((s) => s.eventId === "apk")).toBe(false);
    expect((await backend.getFeatureRun(run.id)).run.engine.gate?.title).toContain("push");

    backend.featureRunFakeScriptForTests([{ stage: "implement", outcome: "hang" }]);
    const hung = await backend.startFeatureRun(ws.id, null, config({ name: "hung", where: "folder" }));
    await until(async () => (await backend.getFeatureRun(hung.id)).run.engine.running?.stage === "implement");
    await backend.featureRunKillStage(hung.id, await execution(backend, hung.id));
    await until(async () => (await backend.getFeatureRun(hung.id)).run.status === "failed");
    expect(backend.featureRunKillsForTests()).toHaveLength(1);
    const killed = await backend.getFeatureRun(hung.id);
    expect(killed.run.engine.gate?.title).toBe("You killed the Implement stage");
    await backend.featureRunStop(hung.id);
    expect((await backend.getFeatureRun(hung.id)).run.status).toBe("stopped");
    await expect(backend.featureRunKillStage(hung.id, 1)).rejects.toThrow("No stage is running");
  });

  it("holds a stage until released, logs config edits, and routes phone replies", async () => {
    const { backend, ws } = await setup();
    backend.featureRunFakeScriptForTests([{ stage: "implement", outcome: "hold" }]);
    const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder", gates: { grill: false, acceptance: false, plan: false, ship: true } }));
    await until(async () => (await backend.getFeatureRun(run.id)).run.engine.running?.stage === "implement");
    const current = (await backend.getFeatureRun(run.id)).run.config;
    await backend.featureRunUpdateConfig(run.id, { ...current, gates: { ...current.gates, ship: false }, events: [{ id: "review-note", when: "after:review", text: "Note." }] });
    await expect(backend.featureRunUpdateConfig(run.id, { ...current, events: [{ id: "a", when: "event:a", text: "x" }] })).rejects.toThrow("a → a");
    backend.featureRunReleaseForTests(run.id);
    await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
    const detail = await backend.getFeatureRun(run.id);
    expect(detail.log.filter((e) => e.kind === "config").map((e) => e.text)).toContain("Gate “Before ship” turned off.");
    expect(backend.featureRunSpawnsForTests(run.id).map((s) => s.eventId ?? s.stage)).toEqual(["grill", "plan", "implement", "review", "review-note", "validate"]);
    expect(detail.log.some((e) => e.kind === "message" && e.tools.length > 0)).toBe(true);

    const gated = await backend.startFeatureRun(ws.id, null, config({ name: "gated", where: "folder", gates: { grill: true, acceptance: false, plan: false, ship: false } }));
    await until(async () => (await backend.getFeatureRun(gated.id)).run.status === "waiting");
    const g = await gate(backend, gated.id);
    await expect(backend.featureRunPhoneReply(gated.id, "maybe", g)).rejects.toThrow("approve");
    await backend.featureRunPhoneReply(gated.id, "approve", g);
    await settle();
    expect((await backend.getFeatureRun(gated.id)).run.engine.gate).toBeNull();
    await backend.featureRunStop(gated.id);
    expect((await backend.getFeatureRun(gated.id)).run.status).toBe("stopped");
    await expect(backend.featureRunPhoneReply(gated.id, "approve", g)).rejects.toThrow();
  });

  it("the fake Copilot changes todos mid-turn: the run records their status history and announces each change", async () => {
    const { backend, ws } = await setup();
    const events: unknown[] = [];
    (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__ = (e, p) => { if (e === "feature-run") events.push(p); };
    backend.featureRunFakeScriptForTests([{ stage: "implement", outcome: "hold" }]);
    const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
    backend.seedSessionTodos(run.sessionId, [
      { id: "a", title: "A", description: null, status: "pending", plan_id: "demo-run-plan" },
      { id: "b", title: "B", description: null, status: "pending", plan_id: "demo-run-plan" },
    ]);
    await until(async () => (await backend.getFeatureRun(run.id)).run.engine.running?.stage === "implement");
    events.length = 0;
    await backend.featureRunFakeTodoForTests(run.id, "a", "in_progress");
    backend.featureRunFakeMessageForTests(run.id, "Writing the test for a.", ["sql", "edit"]);
    await backend.featureRunFakeTodoForTests(run.id, "a", "done");
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect((await backend.listSessionTodos(run.sessionId)).find((t) => t.id === "a")?.status).toBe("done");
    const detail = await backend.getFeatureRun(run.id);
    expect(detail.todoHistory.filter((h) => h.todoId === "a").map((h) => h.status)).toEqual(["pending", "in_progress", "done"]);
    expect(detail.log.some((e) => e.kind === "message" && e.text === "Writing the test for a." && e.tools.join() === "sql,edit")).toBe(true);
    delete (window as unknown as { __WS_EMIT__?: unknown }).__WS_EMIT__;
  });

  it("a scripted turn can move todos, one tool call each", async () => {
    const { backend, ws } = await setup();
    backend.featureRunFakeScriptForTests([{ stage: "implement", outcome: "ok", todos: [{ id: "a", status: "in_progress" }, { id: "a", status: "done" }] }]);
    const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
    backend.seedSessionTodos(run.sessionId, [{ id: "a", title: "A", description: null, status: "pending", plan_id: "demo-run-plan" }]);
    await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
    const detail = await backend.getFeatureRun(run.id);
    expect(detail.todoHistory.map((h) => h.status)).toEqual(["pending", "in_progress", "done"]);
  });

  it("seeded commits, todo dependencies and review findings are what the reads return", async () => {
    const backend = new MemoryBackend();
    backend.seedGitLog("/repo", [{ hash: "h1", short_hash: "h1", message: "feat: a\n\nTodo: a", author: "Dev", date: "now" }]);
    expect((await backend.gitLog("/repo")).map((c) => c.hash)).toEqual(["h1"]);
    expect((await backend.gitLog("/elsewhere")).length).toBeGreaterThan(0);
    backend.seedSessionTodoDeps("s1", [{ todo_id: "b", depends_on: "a" }]);
    expect(await backend.listSessionTodoDeps("s1")).toEqual([{ todo_id: "b", depends_on: "a" }]);
    expect(await backend.listSessionTodoDeps("s2")).toEqual([]);
    const finding = { id: "f1", plan_id: "p", severity: "high", file: "a.ts", line: 3, body: "a leaks", status: "open", todo_id: "a" };
    backend.seedSessionReviewFindings("s1", [finding]);
    expect(await backend.listSessionReviewFindings("s1")).toEqual([finding]);
    expect(await backend.listSessionReviewFindings("s2")).toEqual([]);
  });

  describe("review round 1", () => {
    it("f16: todo commits carry whole messages, over a run's range or found by id", async () => {
      const backend = new MemoryBackend();
      backend.seedGitLog("/repo", [
        { hash: "h3", short_hash: "h3", message: "noise", author: "Dev", date: "now" },
        { hash: "h2", short_hash: "h2", message: "feat: a\n\nTodo: a", author: "Dev", date: "now" },
        { hash: "h1", short_hash: "h1", message: "before\n\nTodo: a", author: "Dev", date: "then" },
      ]);
      const range = await backend.gitTodoCommits("/repo", "h1..HEAD", []);
      expect(range.map((c) => [c.hash, c.message])).toEqual([["h3", "noise"], ["h2", "feat: a"]]);
      expect(range[1].body).toBe("feat: a\n\nTodo: a");
      expect((await backend.gitTodoCommits("/repo", null, ["a"])).map((c) => c.hash)).toEqual(["h2", "h1"]);
      expect(await backend.gitTodoCommits("/repo", null, [])).toEqual([]);
    });

    it("f10/f11: refuses an existing feature branch and records the commit it starts from", async () => {
      const { backend, ws } = await setup();
      backend.seedBranchForTests("feature/taken");
      await expect(backend.startFeatureRun(ws.id, null, config({ name: "taken" }))).rejects.toThrow("already exists");
      const run = await backend.startFeatureRun(ws.id, null, config());
      expect(run.baseCommit).toMatch(/^[0-9a-f]{40}$/);
      await expect(backend.startFeatureRun(ws.id, null, config())).rejects.toThrow("already exists");
    });

    it("f8/f14/f15: gate ids guard actions; the Inbox item goes to the child workstream even when muted, focuses the run, and is bounded", async () => {
      const { backend, ws } = await setup();
      await backend.setInboxMute(true);
      const idea = "x".repeat(10);
      backend.featureRunFakeScriptForTests([{ stage: "grill", outcome: "needs_input", text: `NEEDS INPUT: ${"why ".repeat(3000)}`, times: 1 }]);
      const run = await backend.startFeatureRun(ws.id, null, config({ idea }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.engine.gate?.kind === "question");
      const gate = (await backend.getFeatureRun(run.id)).run.engine.gate!;
      expect(gate.id).toMatch(/^g\d+$/);
      await expect(backend.featureRunAnswer(run.id, "late", "g999")).rejects.toThrow("already handled");
      const inbox = (await backend.getPrInbox()).agent_messages ?? [];
      const item = inbox.find((m) => m.body.includes(`(feature-run:${run.id})`))!;
      expect(item.workstream_id).toBe(run.childWorkstreamId);
      expect(item.body.length).toBeLessThan(4200);
      const thread = (await backend.companionListSessions()).find((t) => t.tileId === `feature-run:${run.id}`)!;
      expect(thread.messages.some((m) => m.text.includes(`[${gate.id}]`))).toBe(true);
      expect(thread.messages.every((m) => m.text.length <= 4000)).toBe(true);
      await backend.featureRunAnswer(run.id, "fine", gate.id);
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
    });

    it("f1: neither starting nor editing a run may skip Ship; unknown runs and workstreams are refused", async () => {
      const { backend, ws } = await setup();
      await expect(backend.startFeatureRun(ws.id, null, config({ where: "folder", skip: { ship: true } }))).rejects.toThrow("Ship can't be skipped");
      backend.featureRunFakeScriptForTests([{ stage: "implement", outcome: "hold" }]);
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.engine.running?.stage === "implement");
      const current = (await backend.getFeatureRun(run.id)).run.config;
      await expect(backend.featureRunUpdateConfig(run.id, { ...current, skip: { ship: true } })).rejects.toThrow("Ship can't be skipped");
      backend.featureRunReleaseForTests(run.id);
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
      await expect(backend.getFeatureRun("nope")).rejects.toThrow("No feature run");
      await expect(backend.startFeatureRun("nope", null, config())).rejects.toThrow("No workstream");
      await expect(backend.featureRunWorkspace("nope")).rejects.toThrow("No workstream");
    });

    it("f12: a plan turn that wrote no acceptance.md opens a recoverable failure gate instead of the acceptance gate", async () => {
      const { backend, ws } = await setup();
      backend.featureRunFakeScriptForTests([{ stage: "plan", outcome: "no_acceptance", times: 1 }]);
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder", gates: { grill: false, acceptance: true, plan: false, ship: false } }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "failed");
      expect((await backend.getFeatureRun(run.id)).run.engine.gate?.text).toContain("acceptance.md");
      await backend.featureRunRetryStage(run.id, await gate(backend, run.id));
      await until(async () => (await backend.getFeatureRun(run.id)).run.engine.gate?.kind === "acceptance");
      const features = await backend.listSessionFeatures(run.sessionId);
      expect(features.features[0].acceptancePath).toMatch(/acceptance\.md$/);
    });
  });

  describe("review round 2", () => {
    const gateOf = async (backend: MemoryBackend, id: string) => (await backend.getFeatureRun(id)).run.engine.gate!.id;

    it("f6: gate actions and phone replies must name their gate; Stop is run-level", async () => {
      const { backend, ws } = await setup();
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder", gates: { grill: true, acceptance: false, plan: false, ship: false } }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "waiting");
      await expect(backend.featureRunApprove(run.id)).rejects.toThrow("which gate");
      await expect(backend.featureRunPhoneReply(run.id, "approve")).rejects.toThrow("which gate");
      await expect(backend.featureRunPhoneReply(run.id, "stop", "g999")).rejects.toThrow("already handled");
      expect((await backend.featureRunStop(run.id)).status).toBe("stopped");
    });

    it("f4: Kill names its turn; a timer-backed turn is killed without its side effects", async () => {
      const { backend, ws } = await setup();
      backend.featureRunFakeDelayForTests(30);
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.engine.running?.stage === "grill");
      const execution = (await backend.getFeatureRun(run.id)).run.engine.execution!;
      await expect(backend.featureRunKillStage(run.id, execution + 1)).rejects.toThrow("already ended");
      await backend.featureRunKillStage(run.id, execution);
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "failed");
      await new Promise((r) => setTimeout(r, 60));
      const detail = await backend.getFeatureRun(run.id);
      expect(detail.run.engine.gate?.title).toBe("You killed the Grill stage");
      expect(detail.log.some((e) => e.kind === "message")).toBe(false);
      expect(backend.featureRunKillsForTests()).toHaveLength(1);
    });

    it("f7: a turn that crashed before the session started doesn't count as one; an answered turn does, from its start signal", async () => {
      const { backend, ws } = await setup();
      backend.featureRunFakeScriptForTests([{ stage: "grill", outcome: "crash", times: 1 }]);
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
      const spawns = backend.featureRunSpawnsForTests(run.id);
      expect(spawns.slice(0, 2).map((s) => s.first)).toEqual([true, true]);
      expect(spawns.slice(2).every((s) => !s.first)).toBe(true);
    });

    it("f11: a run's Inbox item opens while its workstream exists, even with no Plan tile", async () => {
      const { backend, ws } = await setup();
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder", gates: { grill: true, acceptance: false, plan: false, ship: false } }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "waiting");
      const item = ((await backend.getPrInbox()).agent_messages ?? []).find((m) => m.tile_id === `feature-run:${run.id}`)!;
      expect(item.available).toBe(true);
      void gateOf;
    });
  });

  describe("review round 3", () => {
    it("f8: acceptance.md removed by an after-Plan prompt stops the run before Implement; restored, a retry goes on", async () => {
      const { backend, ws } = await setup();
      backend.featureRunFakeScriptForTests([{ eventId: "tidy", outcome: "hold", times: 1 }]);
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder", events: [{ id: "tidy", when: "after:plan", text: "Tidy." }] }));
      await until(async () => ((r) => r?.kind === "event" && r.id === "tidy")((await backend.getFeatureRun(run.id)).run.engine.running));
      backend.featureRunAcceptanceForTests(run.id, false);
      backend.featureRunReleaseForTests(run.id);
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "failed");
      const failed = (await backend.getFeatureRun(run.id)).run;
      expect(failed.engine.gate).toMatchObject({ stage: "plan", title: "acceptance.md is missing" });
      expect(backend.featureRunSpawnsForTests(run.id).some((s) => s.stage === "implement")).toBe(false);
      backend.featureRunAcceptanceForTests(run.id, true);
      await backend.featureRunRetryStage(run.id, failed.engine.gate!.id);
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
    });

    it("f4: a turn killed while it makes todo changes makes no more, writes nothing, and isn't evidence of a session", async () => {
      const { backend, ws } = await setup();
      backend.featureRunFakeDelayForTests(15);
      backend.featureRunFakeScriptForTests([{ stage: "plan", outcome: "ok", todos: [{ id: "a", status: "in_progress" }, { id: "a", status: "done" }] }]);
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
      backend.seedSessionTodos(run.sessionId, [{ id: "a", title: "A", description: null, status: "pending", plan_id: "p" }]);
      await until(async () => (await backend.getFeatureRun(run.id)).run.engine.running?.stage === "plan", 400);
      await until(async () => (await backend.listSessionTodos(run.sessionId)).some((t) => t.status === "in_progress"), 400);
      await backend.featureRunKillStage(run.id, (await backend.getFeatureRun(run.id)).run.engine.execution!);
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "failed");
      await new Promise((r) => setTimeout(r, 80));
      expect((await backend.listSessionTodos(run.sessionId)).find((t) => t.id === "a")?.status).toBe("in_progress");
      const detail = await backend.getFeatureRun(run.id);
      expect(detail.log.some((e) => e.kind === "message" && e.text === "Spec · Acceptance · Plan done.")).toBe(false);
      expect((await backend.listSessionFeatures(run.sessionId)).features[0]?.hasPlan ?? false).toBe(false);
    });

    it("f4: killing a turn that crashed before its session started doesn't mark the session started", async () => {
      const { backend, ws } = await setup();
      backend.featureRunFakeScriptForTests([{ stage: "grill", outcome: "hang", silent: true, times: 1 }]);
      const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
      await until(async () => (await backend.getFeatureRun(run.id)).run.engine.running?.stage === "grill");
      await backend.featureRunKillStage(run.id, (await backend.getFeatureRun(run.id)).run.engine.execution!);
      await until(async () => (await backend.getFeatureRun(run.id)).run.status === "failed");
      expect((await backend.getFeatureRun(run.id)).run.engine.sessionStarted).toBe(false);
    });
  });

  it("a turn the fake ends with task_complete answers with its summary (AT-6 fix)", async () => {
    const { backend, ws } = await setup();
    backend.featureRunFakeScriptForTests([{ eventId: "summary", outcome: "ok", taskComplete: true, text: "Commits: fbda0ea [write-guide]" }]);
    const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder", events: [{ id: "summary", when: "run:finish", text: "Summarize." }] }));
    await until(async () => (await backend.getFeatureRun(run.id)).run.status === "done");
    const log = (await backend.getFeatureRun(run.id)).log;
    expect(log.find((e) => e.kind === "message" && e.text === "Commits: fbda0ea [write-guide]")?.tools).toEqual(["task_complete"]);
  });

  it("a subagent's final answer is not the turn's answer: the main agent's NEEDS INPUT opens the question (AT-10 fix)", async () => {
    const { backend, ws } = await setup();
    backend.featureRunFakeScriptForTests([{
      stage: "implement", outcome: "ok", times: 1, taskComplete: true,
      subagent: "**Verdict: pass**\n\nNo issues found.", text: "NEEDS INPUT: Do you accept CONTRIBUTING.md as it is?",
    }]);
    const run = await backend.startFeatureRun(ws.id, null, config({ where: "folder" }));
    await until(async () => (await backend.getFeatureRun(run.id)).run.engine.gate?.kind === "question");
    const detail = await backend.getFeatureRun(run.id);
    expect(detail.run.engine.gate?.question).toBe("Do you accept CONTRIBUTING.md as it is?");
    expect(detail.log.some((e) => e.text.includes("Verdict: pass"))).toBe(false);
    // The fake printed what the real CLI does: the subagent's final answer under its agentId, then the main task_complete.
    const events = backend.featureRunEventsForTests(run.id, "implement");
    expect(events.map((e) => e.type)).toEqual(["session.start", "subagent.started", "assistant.message", "subagent.completed", "session.task_complete"]);
    expect(events[2]).toMatchObject({ agentId: expect.any(String), data: { phase: "final_answer" } });
  });
});
