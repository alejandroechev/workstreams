/**
 * Feature runs in memory (ADR 049): the run engine of
 * `src/domain/feature-run-engine.ts` driven by a fake Copilot that replays
 * scripted outcomes per stage or event prompt, with a spawn log (argv,
 * session, model, prompt) and a kill log for E2E. Mirrors what
 * `src-tauri/src/feature_runs.rs` stores and notifies.
 */
import { stageLabel, validateConfig, type FeatureRunConfig, type StageKey } from "../domain/feature-runs";
import {
  acceptanceGuard,
  advance,
  answerQuestion,
  approveGate,
  beginStep,
  checkExecution,
  completeStep,
  pendingAcceptanceCheck,
  resolveAcceptanceCheck,
  configChanges,
  eventStartText,
  phoneWants,
  requestChanges,
  resumeWithInstructions,
  retryStage,
  stopRun,
  newEngine,
  STALE_GATE,
  type Effect,
  type FeatureRun,
  type FeatureRunDetail,
  type FeatureRunLogEntry,
  type FeatureRunWorkspace,
  type LogKind,
  type Spawn,
  type StepOutcome,
} from "../domain/feature-run-engine";
import { headlessArgv, needsInputQuestion } from "../domain/periodic-schedules";
import { clip, NOTIFY_MAX } from "../domain/notify-clip";
import { turnAnswer, type TurnEvent } from "../domain/turn-answer";
import { recordTodoStatuses, type TodoTransition } from "../domain/todo-history";
import type { Project, Tile, TileType, Workstream } from "../domain/types";

/** What a scripted turn does. */
export interface FakeCopilotRule {
  stage?: StageKey;
  eventId?: string;
  /** Only for the run with this name. */
  run?: string;
  /** How many turns it answers; unlimited when absent. */
  times?: number;
  /**
   * ok (a message and a tool call), crash (exit 1), needs_input, hang (until
   * killed), hold (until released), review_failed, no_answer, or no_acceptance
   * (an ok plan turn that wrote no acceptance.md).
   */
  outcome: "ok" | "crash" | "needs_input" | "hang" | "hold" | "review_failed" | "no_answer" | "no_acceptance";
  /** The turn prints nothing, its session start included (with hang: killed before the CLI started). */
  silent?: boolean;
  /** A subagent (its events carry an agentId) whose own final answer comes before the main agent's reply. */
  subagent?: string;
  /**
   * The agent ends the turn with Copilot's `task_complete` tool, as real runs
   * do: the reply (`text`) is its summary, the tool call is `task_complete`
   * (RunParser reads the summary as the answer).
   */
  taskComplete?: boolean;
  /** The final message; defaults per outcome. */
  text?: string;
  tools?: string[];
  /** Todo status changes an ok turn makes before answering, one `sql` call each. */
  todos?: Array<{ id: string; status: string }>;
}

export interface FeatureRunSpawn {
  runId: string;
  runName: string;
  kind: Spawn["kind"];
  stage: StageKey;
  eventId: string | null;
  prompt: string;
  model: string | null;
  first: boolean;
  sessionId: string;
  program: string;
  args: string[];
  cwd: string;
  pid: number;
}

/** What the run engine needs from the rest of the memory backend. */
export interface FeatureRunHost {
  workstream(id: string): Workstream | undefined;
  project(id: string): Project | undefined;
  createWorkstream(name: string, directory: string, opts: { projectId?: string; workstreamType?: string; worktreeBranch?: string }): Promise<Workstream>;
  createTile(workstreamId: string, type: TileType, title: string, config: string): Promise<Tile>;
  /** A mandatory Inbox item: kept even while the Inbox is muted. */
  postInbox(workstreamId: string, tileId: string, title: string, body: string): Promise<void>;
  postPhone(thread: string, workstreamId: string, text: string, title: string): Promise<void>;
  seedSessionFeatures(sessionId: string, payload: import("./types").SessionFeaturesPayload): void;
  sessionTodos(sessionId: string): Array<{ id: string; status: string }>;
  setSessionTodoStatus(sessionId: string, todoId: string, status: string): void;
  copilotCommand(workstreamId: string): string | null;
  emit(event: string, payload: unknown): void;
}

interface Pending {
  pid: number;
  /** An outcome ends the turn now (killed, released); null lets it go on as scripted. */
  resolve: (outcome: StepOutcome | null) => void;
  killed: boolean;
}

const GATE_REQUIRED = "Say which gate you are acting on: pass its id (engine.gate.id in feature_run.get).";
function requireGate(gateId: string | null | undefined): string {
  if (!gateId) throw new Error(GATE_REQUIRED);
  return gateId;
}

const genId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `id-${Math.random().toString(36).slice(2)}`);

export class MemoryFeatureRuns {
  private runs = new Map<string, FeatureRun>();
  private logs = new Map<string, FeatureRunLogEntry[]>();
  private history = new Map<string, TodoTransition[]>();
  private spawns: FeatureRunSpawn[] = [];
  private kills: Array<{ runId: string; pid: number }> = [];
  private worktrees: Array<{ branch: string; path: string }> = [];
  private dirty = new Set<string>();
  private events: Array<{ runId: string; stage: StageKey; events: TurnEvent[] }> = [];
  private branches = new Set<string>();
  /** Runs whose session has an acceptance.md. */
  private acceptance = new Set<string>();
  private rules: FakeCopilotRule[] = [];
  private pending = new Map<string, Pending>();
  private driving = new Map<string, { dirty: boolean }>();
  private seq = 0;
  private lastAt = 0;
  private nextPid = 40_000;
  delayMs = 20;

  constructor(private host: FeatureRunHost) {}

  // ── Test seams ──────────────────────────────────────────────────────
  setScript(rules: FakeCopilotRule[]): void {
    this.rules = structuredClone(rules);
  }
  spawnLog(runId?: string): FeatureRunSpawn[] {
    return structuredClone(this.spawns.filter((s) => !runId || s.runId === runId));
  }
  killLog(): Array<{ runId: string; pid: number }> {
    return structuredClone(this.kills);
  }
  worktreeLog(): Array<{ branch: string; path: string }> {
    return structuredClone(this.worktrees);
  }
  /** Whether the run's session has acceptance.md (an after-Plan prompt may remove it). */
  setAcceptance(runId: string, present: boolean): void {
    if (present) this.acceptance.add(runId);
    else this.acceptance.delete(runId);
  }
  /** A branch that already exists in the repo (local or remote). */
  seedBranch(name: string): void {
    this.branches.add(name);
  }
  setDirty(directory: string, dirty: boolean): void {
    if (dirty) this.dirty.add(directory);
    else this.dirty.delete(directory);
  }
  /** The agent changing a todo with a `sql` tool call, as the run's events show it. */
  async fakeTodo(runId: string, todoId: string, status: string): Promise<void> {
    const run = this.require(runId);
    this.host.setSessionTodoStatus(run.sessionId, todoId, status);
    // As in the native runner: the finished tool call is observed first, and
    // the agent's message listing it is logged after.
    this.observeTodos(runId);
    this.log(runId, run.engine.running?.stage ?? "implement", "message", `Set ${todoId} to ${status.replace("_", " ")}.`, ["sql"]);
    this.announce(runId);
  }
  /** An agent message (with its tool calls) in the running stage. */
  fakeMessage(runId: string, text: string, tools: string[] = []): void {
    const run = this.require(runId);
    this.log(runId, run.engine.running?.stage ?? "implement", "message", text, tools);
    this.announce(runId);
  }
  /** Ends a `hold` turn with an ok answer. */
  release(runId: string): void {
    const pending = this.pending.get(runId);
    if (!pending) throw new Error(`No turn is running in ${runId}`);
    this.pending.delete(runId);
    pending.resolve({ status: "ok", answer: "Done." });
  }

  // ── Reads ───────────────────────────────────────────────────────────
  async list(origin?: string | null): Promise<FeatureRun[]> {
    return [...this.runs.values()]
      .filter((r) => !origin || r.originWorkstreamId === origin)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .map((r) => structuredClone(r));
  }

  async get(id: string): Promise<FeatureRunDetail> {
    const run = this.require(id);
    return structuredClone({ run, log: this.logs.get(id) ?? [], todoHistory: this.history.get(id) ?? [] });
  }

  async workspace(workstreamId: string): Promise<FeatureRunWorkspace> {
    const ws = this.host.workstream(workstreamId);
    if (!ws) throw new Error(`No workstream ${workstreamId}`);
    return {
      directory: ws.directory,
      isWorktree: ws.workstream_type === "worktree",
      hasRepo: !!ws.project_id && !!this.host.project(ws.project_id),
      branch: ws.worktree_branch ?? ws.git_branch ?? null,
      dirty: !!ws.directory && this.dirty.has(ws.directory),
    };
  }

  private require(id: string): FeatureRun {
    const run = this.runs.get(id);
    if (!run) throw new Error(`No feature run ${id}`);
    return run;
  }

  // ── Start ───────────────────────────────────────────────────────────
  async start(originWorkstreamId: string, planTileId: string | null, input: FeatureRunConfig): Promise<FeatureRun> {
    const problems = validateConfig(input);
    if (problems.length > 0) throw new Error(problems.join(" "));
    const ws = this.host.workstream(originWorkstreamId);
    if (!ws) throw new Error(`No workstream ${originWorkstreamId}`);
    const config = structuredClone(input);
    const project = ws.project_id ? this.host.project(ws.project_id) : undefined;
    let directory = ws.directory;
    let branch = ws.worktree_branch ?? ws.git_branch ?? null;
    const baseBranch = branch ?? "main";
    // As the native start: the commit the run starts from is its diff base.
    const baseCommit = `${(this.nextPid++).toString(16)}0000000000000000000000000000000000000`.slice(0, 40);
    let childWorkstreamId: string | null = null;
    let planTile = planTileId;
    const id = genId();
    if (config.where === "new_worktree") {
      if (!project) throw new Error("This workstream has no repository, so a run can't get a new worktree. Choose This workstream's folder.");
      branch = `feature/${config.name}`;
      if (this.branches.has(branch) || this.worktrees.some((w) => w.branch === branch)) {
        throw new Error(`A branch ${branch} already exists; choose another name for the run.`);
      }
      directory = `${project.directory}-worktrees/feature-${config.name}`;
      if (this.worktrees.some((w) => w.path === directory)) throw new Error(`There is already a folder at ${directory}; choose another name.`);
      this.worktrees.push({ branch, path: directory });
      this.branches.add(branch);
      const child = await this.host.createWorkstream(`feature: ${config.name}`, directory, { projectId: project.id, workstreamType: "worktree", worktreeBranch: branch });
      const tile = await this.host.createTile(child.id, "plan", "Plan", JSON.stringify({ featureRunId: id }));
      await this.host.createTile(child.id, "file_explorer", "Repo Explorer", "{}");
      childWorkstreamId = child.id;
      planTile = tile.id;
    } else if (config.where === "worktree" && ws.workstream_type !== "worktree") {
      throw new Error("This workstream isn't a worktree.");
    }
    if (!directory) throw new Error("This workstream has no folder.");
    const now = Date.now() + this.runs.size;
    const run: FeatureRun = {
      id, name: config.name, originWorkstreamId, childWorkstreamId, planTileId: planTile, where: config.where,
      directory, branch, baseBranch, baseCommit, sessionId: genId(), config, engine: newEngine(), status: "running",
      createdAt: now, updatedAt: now,
    };
    this.runs.set(id, run);
    this.log(id, "idea", "config", `Started “${run.name}” in ${directory}${branch ? ` on ${branch}` : ""}.`);
    if (childWorkstreamId) this.host.emit("state-changed", { entity: "workstream", id: childWorkstreamId, action: "created" });
    this.announce(id);
    this.kick(id);
    return structuredClone(run);
  }

  // ── Actions ─────────────────────────────────────────────────────────
  private async act(id: string, apply: (run: FeatureRun) => Effect[]): Promise<FeatureRun> {
    const run = this.require(id);
    const effects = apply(run);
    run.status = run.engine.status;
    run.updatedAt = Date.now();
    await this.applyEffects(run, effects);
    this.announce(id);
    this.kick(id);
    return structuredClone(run);
  }

  private replace(run: FeatureRun, result: { state: FeatureRun["engine"]; effects: Effect[] }): Effect[] {
    run.engine = result.state;
    return result.effects;
  }

  // Gate actions name the gate they were made for (as feature_runs::act).
  approve(id: string, gateId?: string | null) {
    return this.act(id, (run) => this.replace(run, approveGate(run.engine, run.config, requireGate(gateId))));
  }
  requestChanges(id: string, text: string, gateId?: string | null) {
    return this.act(id, (run) => this.replace(run, requestChanges(run.engine, run.config, text, requireGate(gateId))));
  }
  answer(id: string, text: string, gateId?: string | null) {
    return this.act(id, (run) => this.replace(run, answerQuestion(run.engine, run.config, text, requireGate(gateId))));
  }
  retry(id: string, gateId?: string | null) {
    return this.act(id, (run) => this.replace(run, retryStage(run.engine, run.config, requireGate(gateId))));
  }
  resume(id: string, text: string, gateId?: string | null) {
    return this.act(id, (run) => this.replace(run, resumeWithInstructions(run.engine, run.config, text, requireGate(gateId))));
  }
  /** Run-level: stops whatever the run is doing; stored before the kill. */
  stop(id: string) {
    return this.act(id, (run) => {
      const effects = this.replace(run, stopRun(run.engine));
      this.killProcess(id);
      return effects;
    });
  }
  updateConfig(id: string, next: FeatureRunConfig) {
    return this.act(id, (run) => {
      const config = { ...structuredClone(next), idea: run.config.idea, name: run.config.name, where: run.config.where };
      const problems = validateConfig(config);
      if (problems.length > 0) throw new Error(problems.join(" "));
      const stage = run.engine.running?.stage ?? run.engine.gate?.stage ?? "idea";
      const effects: Effect[] = configChanges(run.config, config).map((text) => ({ kind: "log", entry: { stage, kind: "config", text } }));
      run.config = config;
      return effects;
    });
  }

  async killStage(id: string, execution: number): Promise<FeatureRun> {
    const run = this.require(id);
    if (!run.engine.running) throw new Error("No stage is running.");
    checkExecution(run.engine, execution);
    if (!this.killProcess(id)) {
      return this.act(id, (r) => this.replace(r, completeStep(r.engine, r.config, { status: "killed", sessionStarted: false })));
    }
    return structuredClone(run);
  }

  async phoneReply(id: string, text: string, gateId?: string | null): Promise<FeatureRun> {
    const run = this.require(id);
    if (!gateId) throw new Error("This reply doesn't say which gate it answers: reply to the run's latest message.");
    const word = text.trim().replace(/[.!]+$/, "").toLowerCase();
    if (word === "stop") {
      if (run.engine.gate?.id !== gateId) throw new Error(STALE_GATE);
      return this.stop(id);
    }
    const kind = run.engine.gate?.kind;
    if (kind === "question") return this.answer(id, text.trim(), gateId);
    if (kind && kind !== "failure") {
      if (word === "approve") return this.approve(id, gateId);
      throw new Error("This run is waiting at a gate: reply “approve” or “stop”.");
    }
    throw new Error("This run isn't waiting for a reply.");
  }

  private killProcess(id: string): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    pending.killed = true;
    this.kills.push({ runId: id, pid: pending.pid });
    // No evidence from the kill itself: a session start was stored as it arrived.
    pending.resolve({ status: "killed" });
    return true;
  }

  // ── Effects and notifications ───────────────────────────────────────
  private log(runId: string, stage: StageKey, kind: LogKind, text: string, tools: string[] = []): void {
    const list = this.logs.get(runId) ?? [];
    list.push({ seq: ++this.seq, stage, kind, text, tools, at: this.now() });
    this.logs.set(runId, list);
  }

  /** A strictly increasing clock, so the log and the todo history order like real events. */
  private now(): number {
    this.lastAt = Math.max(Date.now(), this.lastAt + 1);
    return this.lastAt;
  }

  /** Records the todos whose status changed since last seen; true when any did. */
  private observeTodos(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    const history = this.history.get(runId) ?? [];
    const changes = recordTodoStatuses(history, this.host.sessionTodos(run.sessionId), this.now());
    if (changes.length === 0) return false;
    this.history.set(runId, [...history, ...changes]);
    return true;
  }

  private async applyEffects(run: FeatureRun, effects: Effect[]): Promise<void> {
    for (const effect of effects) {
      if (effect.kind === "log") {
        this.log(run.id, effect.entry.stage, effect.entry.kind, effect.entry.text);
        continue;
      }
      const headline = effect.event === "finish"
        ? `Feature run “${run.name}” finished`
        : effect.event === "failure"
          ? `Feature run “${run.name}”: ${effect.title}`
          : `Feature run “${run.name}” is waiting: ${effect.title}`;
      const text = clip(effect.text, NOTIFY_MAX);
      if (effect.event !== "finish") {
        // The run's own workstream (the child of a new-worktree run), and a marker the Plan tile focuses the run by.
        const body = `${stageLabel(effect.stage)} · ${run.directory}\n\n${text}\n\n(feature-run:${run.id})`;
        await this.host.postInbox(run.childWorkstreamId ?? run.originWorkstreamId, run.planTileId ?? `feature-run:${run.id}`, clip(headline, 120), body);
        this.host.emit("state-changed", { entity: "agent_message", id: "", action: "added" });
      }
      if (phoneWants(run.config.phone, effect.event)) {
        const reply = effect.event === "question" ? "\n\nReply to answer." : effect.event === "gate" ? "\n\nReply “approve” or “stop”." : "";
        const tag = effect.gateId ? ` [${effect.gateId}]` : "";
        await this.host.postPhone(`feature-run:${run.id}`, run.originWorkstreamId, clip(`${headline}${tag}\n${text}${reply}`, NOTIFY_MAX), `Feature run: ${run.name}`);
        this.host.emit("state-changed", { entity: "companion_message", id: "", action: "added" });
      }
    }
  }

  private announce(id: string): void {
    this.host.emit("feature-run", { id });
  }

  // ── The runner ──────────────────────────────────────────────────────
  private kick(id: string): void {
    const active = this.driving.get(id);
    if (active) {
      active.dirty = true;
      return;
    }
    this.driving.set(id, { dirty: false });
    void this.drive(id);
  }

  private async drive(id: string): Promise<void> {
    for (;;) {
      const run = this.runs.get(id);
      if (!run) break;
      const advanced = advance(run.engine, run.config);
      run.engine = advanced.state;
      // The Plan→Implement check: acceptance.md must still be there (f8).
      while (pendingAcceptanceCheck(run.engine)) {
        const checked = resolveAcceptanceCheck(run.engine, run.config, this.acceptance.has(id));
        const next = advance(checked.state, run.config);
        run.engine = next.state;
        advanced.effects.push(...checked.effects, ...next.effects);
      }
      const begun = beginStep(run.engine, run.config);
      if (begun) run.engine = begun.state;
      run.status = run.engine.status;
      await this.applyEffects(run, advanced.effects);
      if (!begun) {
        this.announce(id);
        const active = this.driving.get(id);
        if (active?.dirty) {
          active.dirty = false;
          continue;
        }
        this.driving.delete(id);
        return;
      }
      const spawn = begun.spawn;
      this.log(id, spawn.stage, spawn.kind === "event" ? "event" : "stage",
        spawn.eventId ? eventStartText(run.config, spawn.eventId, "run:finish") : `Turn started${spawn.model ? ` (model ${spawn.model})` : ""}.`);
      this.observeTodos(id);
      const outcome = await this.execute(run, spawn);
      const current = this.runs.get(id);
      if (!current) break;
      const done = completeStep(current.engine, current.config, acceptanceGuard(current.engine, current.config, outcome, this.acceptance.has(id)));
      current.engine = done.state;
      current.status = current.engine.status;
      current.updatedAt = Date.now();
      this.observeTodos(id);
      await this.applyEffects(current, done.effects);
      this.announce(id);
    }
    this.driving.delete(id);
  }

  private matchRule(run: FeatureRun, spawn: Spawn): FakeCopilotRule | null {
    const rule = this.rules.find((r) =>
      (r.times === undefined || r.times > 0)
      && (!r.run || r.run === run.name)
      && (r.eventId ? r.eventId === spawn.eventId : spawn.kind === "turn" && (!r.stage || r.stage === spawn.stage)));
    if (rule && rule.times !== undefined) rule.times -= 1;
    return rule ?? null;
  }

  private seedFeature(run: FeatureRun, stage: StageKey, writesAcceptance: boolean): void {
    const dir = `/sessions/${run.sessionId}/files/features/${run.name}`;
    const plan = stage !== "grill";
    if (plan && writesAcceptance) this.acceptance.add(run.id);
    const grill = run.engine.stages.grill !== "skipped";
    this.host.seedSessionFeatures(run.sessionId, {
      features: [{
        name: run.name, hasGrillMe: grill, hasPlan: plan, grillMePath: grill ? `${dir}/grill-me.md` : null, planPath: plan ? `${dir}/plan.md` : null,
        acceptancePath: this.acceptance.has(run.id) ? `${dir}/acceptance.md` : null,
        planId: plan ? `${run.name}-plan` : null, planTitle: plan ? run.name : null, planStatus: plan ? "active" : null,
        planCreatedAt: plan ? new Date().toISOString() : null, derivedStatus: plan ? "active" : "drafting",
        todosTotal: 0, todosDone: 0, todosInProgress: 0, todosBlocked: 0, lastTouchedAt: new Date().toISOString(),
      }],
      currentPlanId: plan ? `${run.name}-plan` : null,
    });
  }

  private async execute(run: FeatureRun, spawn: Spawn): Promise<StepOutcome> {
    const command = this.host.copilotCommand(run.originWorkstreamId);
    const { program, args } = headlessArgv(command, spawn.prompt, run.sessionId, spawn.first);
    if (spawn.model && !/(^|\s)--model(=|\s|$)/.test(command ?? "")) args.push("--model", spawn.model);
    const pid = ++this.nextPid;
    this.spawns.push({
      runId: run.id, runName: run.name, kind: spawn.kind, stage: spawn.stage, eventId: spawn.eventId ?? null, prompt: spawn.prompt,
      model: spawn.model, first: spawn.first, sessionId: run.sessionId, program, args, cwd: run.directory, pid,
    });
    this.announce(run.id);
    const rule = this.matchRule(run, spawn);
    const outcome = rule?.outcome ?? "ok";
    const tools = rule?.tools ?? (rule?.taskComplete ? ["task_complete"] : ["bash"]);
    // As the native runner: the CLI's session start arrives before anything
    // else and is stored as it arrives; a crash (or a silent turn) never got that far.
    if (outcome !== "crash" && !rule?.silent) {
      const live = this.runs.get(run.id);
      if (live) live.engine = { ...live.engine, sessionStarted: true };
    }
    // Every turn stays registered until it ends, so Kill stage reaches it at
    // any point; once killed it has no more side effects (todos, messages,
    // feature files).
    let wasKilled = false;
    const ended = new Promise<StepOutcome | null>((resolve) => {
      this.pending.set(run.id, {
        pid,
        resolve: (value) => {
          if (value?.status === "killed") wasKilled = true;
          resolve(value);
        },
        killed: false,
      });
    });
    const KILLED: StepOutcome = { status: "killed" };
    const finish = <T,>(value: T): T => {
      if (this.pending.get(run.id)?.pid === pid) this.pending.delete(run.id);
      return value;
    };
    const wait = (ms: number) => Promise.race([new Promise<null>((r) => setTimeout(() => r(null), ms)), ended]);
    if (outcome === "hang" || outcome === "hold") {
      // Only a release (ok) or a kill ends these.
      const early = (await ended)!;
      if (early.status !== "ok") return finish(early);
      this.log(run.id, spawn.stage, "message", "Done.", tools);
      if (spawn.kind === "turn" && (spawn.stage === "grill" || spawn.stage === "plan")) this.seedFeature(run, spawn.stage, true);
      return finish(early);
    }
    await wait(this.delayMs);
    if (wasKilled) return finish(KILLED);
    if (outcome === "crash") {
      // A network error before the CLI printed anything: no evidence the session exists.
      return finish({ status: "failed", error: "The run ended with exit code 1: Error: network unreachable", sessionStarted: false });
    }
    const text = rule?.text ?? (outcome === "needs_input" ? "NEEDS INPUT: Should Retry reuse the quality?" : outcome === "review_failed" ? "REVIEW FAILED: 1 finding still open." : spawn.kind === "event" ? `Done: ${spawn.eventId}.` : `${stageLabel(spawn.stage)} done.`);
    if (outcome === "no_answer") return finish({ status: "ok", answer: null });
    for (const change of rule?.todos ?? []) {
      await wait(Math.max(1, this.delayMs));
      if (wasKilled) return finish(KILLED);
      await this.fakeTodo(run.id, change.id, change.status);
    }
    if (wasKilled) return finish(KILLED);
    // What the real CLI prints for this turn, read the way RunParser reads it.
    const events: TurnEvent[] = [];
    if (!rule?.silent) events.push({ type: "session.start", data: { sessionId: run.sessionId } });
    if (rule?.subagent) {
      const agentId = `sub-${pid}`;
      events.push(
        { type: "subagent.started", data: { agentName: "code-review" } },
        { type: "assistant.message", data: { content: rule.subagent, phase: "final_answer" }, agentId },
        { type: "subagent.completed", data: { agentName: "code-review" } },
      );
    }
    events.push(rule?.taskComplete
      ? { type: "session.task_complete", data: { summary: text, success: true } }
      : { type: "assistant.message", data: { content: text, phase: "final_answer" } });
    this.events.push({ runId: run.id, stage: spawn.stage, events });
    const read = turnAnswer(events);
    read.messages.forEach((message, i) => this.log(run.id, spawn.stage, "message", message, i === read.messages.length - 1 ? tools : []));
    if (spawn.kind === "turn" && (spawn.stage === "grill" || spawn.stage === "plan")) this.seedFeature(run, spawn.stage, outcome !== "no_acceptance");
    finish(null);
    const answer = read.answer;
    if (answer === null) return { status: "ok", answer: null };
    const question = needsInputQuestion(answer);
    if (question !== null) return { status: "needs_input", answer, question };
    return { status: "ok", answer };
  }

  /** The events the fake printed for a run's turns of `stage`, last turn's. */
  eventsFor(runId: string, stage: StageKey): TurnEvent[] {
    return structuredClone([...this.events].reverse().find((e) => e.runId === runId && e.stage === stage)?.events ?? []);
  }
}
