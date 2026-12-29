/**
 * One tile's review of a PR (ADR 069): the narrator's tools, the tour's plan
 * and coverage, the background review's findings, and the comments you
 * approve. The controller owns the player and the turn; this owns the review.
 */
import { fileWritingReason } from "../command-guard";
import { ABORTED_RESULT, type PlayedChange, type ToolHost } from "../tool-host";
import type { WorkspaceIo } from "../tool-host";
import { ChangeSet, type Coverage, type PrChange } from "./changes";
import { LINE_REFUSED, placementFor, recoverComments, withPlace } from "./comments";
import { findingsPrompt, sortFindings, tourPrompt } from "./prompts";
import type { HistoryRequest, LineAnchor, PrReviewPort, ReviewComment, ReviewConfig, ReviewRun, ReviewState, ReviewTarget, ReviewerModels, TourChapter, TourPlan } from "./types";

export const PLAN_QUESTION = "Start the tour, or ask for a shorter or deeper one.";
export const FINDING_QUESTION = "Comment, dismiss, or ask about it.";
const OPAQUE_TEXT = "This file has no text to show here.\n";

export interface ReviewSnapshot {
  target: ReviewTarget;
  background: boolean;
  models: ReviewerModels;
  phase: ReviewState["phase"];
  loading: boolean;
  loadError: string | null;
  plan: TourPlan | null;
  coverage: Coverage | null;
  run: ReviewRun;
  findings: ReviewState["findings"];
  /** The finding waiting for your decision. */
  current: string | null;
  comments: ReviewComment[];
  posting: boolean;
  /** A command the agent wants to run, waiting for your yes. */
  command: string | null;
}

export interface ReviewSessionDeps {
  tileId: string;
  root: string;
  config: ReviewConfig;
  port: PrReviewPort;
  tools: () => ToolHost;
  io: () => WorkspaceIo;
  cliCommand: string | null;
  /** Typing speed (chars/s), for the tour's rough length. */
  speed: () => number;
  /** Sends the agent a prompt of the app's own (nothing you said). */
  sendPrompt(text: string): void;
  /** Your words, as from the ask box. */
  submit(text: string): void;
  stopTurn(): Promise<void>;
  /** Something changed: redraw, and save (at once when `urgent`). */
  changed(save?: boolean, urgent?: boolean): void;
}

type Args = Record<string, unknown>;
const str = (a: Args, k: string) => (typeof a[k] === "string" ? (a[k] as string).trim() : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const num = (a: Args, k: string) => (Number.isInteger(Number(a[k])) && a[k] !== undefined && a[k] !== null && a[k] !== "" ? Number(a[k]) : undefined);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The tour's rough length: typing the key changes, and about ten seconds of talk per step. */
export function estimateMinutes(set: ChangeSet, chapters: readonly TourChapter[], speed: number): number {
  let seconds = 0;
  for (const ch of chapters) {
    for (const id of ch.key) {
      const c = set.change(id);
      if (c) seconds += 10 + (c.generated ? 0 : set.read([id]).length / Math.max(1, speed));
    }
    if (ch.routine.length > 0) seconds += 10 + ch.routine.length;
  }
  return Math.max(1, Math.round(seconds / 60));
}

export class ReviewSession {
  private set: ChangeSet | null = null;
  private loading = false;
  private loadError: string | null = null;
  private state: ReviewState;
  private runState: ReviewRun = { status: "none", error: null };
  private current: string | null = null;
  private command: string | null = null;
  private commandAllowed = false;
  /** Changes an interruption left half typed, by file, and the file as it shows. */
  private readonly partial = new Map<string, { ids: string[]; content: string }>();
  private posting = false;
  private seq: number;
  private off: (() => void) | null = null;
  /** Bumped by every open and close: a load of an older one does nothing. */
  private opened = 0;

  constructor(private readonly deps: ReviewSessionDeps) {
    const saved = deps.config.state;
    this.state = saved ? { ...saved, comments: recoverComments(saved.comments) } : { phase: "new", plan: null, shown: [], findings: [], comments: [] };
    this.seq = this.state.comments.length;
  }

  /** What the tile's config keeps. */
  get config(): ReviewConfig {
    return { ...this.deps.config, state: { ...this.state, shown: this.set?.shown ?? this.state.shown } };
  }

  snapshot(): ReviewSnapshot {
    const { target, background, models } = this.deps.config;
    return {
      target,
      background,
      models,
      phase: this.state.phase,
      loading: this.loading,
      loadError: this.loadError,
      plan: this.state.plan,
      coverage: this.set?.coverage() ?? null,
      run: this.runState,
      findings: this.state.findings,
      current: this.current,
      comments: this.state.comments,
      posting: this.posting,
      command: this.command,
    };
  }

  /** The tile opened: reads the PR's changes and, the first time, starts the tour and the background review. */
  async open(): Promise<void> {
    const mine = ++this.opened;
    const { port, tileId, root, config } = this.deps;
    this.off?.();
    this.off = port.onRunChanged(tileId, () => void this.refreshRun());
    this.loading = true;
    this.loadError = null;
    this.deps.changed();
    try {
      const files = await port.changes(root, config.target.base, config.target.head);
      if (mine !== this.opened) return;
      this.set = new ChangeSet(files, this.set?.shown ?? this.state.shown);
      if (this.set.changes.length === 0) throw new Error("This PR has no changes to show.");
    } catch (e) {
      if (mine === this.opened) this.loadError = message(e);
      return;
    } finally {
      if (mine === this.opened) {
        this.loading = false;
        this.deps.changed();
      }
    }
    if (this.state.phase === "new") {
      this.state.phase = "tour";
      this.deps.changed(true, true);
      this.deps.sendPrompt(tourPrompt(config.target, this.set));
      if (config.background) await this.startRun();
    }
    await this.refreshRun();
  }

  close(): void {
    this.opened++;
    this.off?.();
    this.off = null;
  }

  /** Runs the background review (again, after it failed). */
  async startRun(): Promise<void> {
    const { port, tileId, root, config, cliCommand } = this.deps;
    this.runState = { status: "running", error: null };
    this.deps.changed();
    try {
      await port.startRun(tileId, { root, target: config.target, models: config.models, cliCommand });
    } catch (e) {
      this.runState = { status: "failed", error: message(e) };
    }
    this.deps.changed();
  }

  private async refreshRun(): Promise<void> {
    if (!this.deps.config.background) return;
    try {
      this.runState = await this.deps.port.run(this.deps.tileId);
    } catch (e) {
      this.runState = { status: "failed", error: message(e) };
    }
    this.deps.changed();
  }

  // ---- what you do in the tile ----

  startTour(): void {
    if (!this.state.plan || this.state.plan.accepted) return;
    this.acceptPlan();
    this.deps.submit("Start the tour.");
  }

  private acceptPlan(): void {
    this.state.plan = { ...this.state.plan!, accepted: true };
    this.deps.changed(true);
  }

  resizeTour(size: "shorter" | "deeper"): void {
    this.deps.submit(size === "shorter" ? "Make the tour shorter." : "Make the tour deeper.");
  }

  /** Ends the first tour, by you or by the narrator: only then are findings read. */
  async endTour(byAgent = false): Promise<void> {
    if (this.state.phase !== "tour") return;
    if (!byAgent) await this.deps.stopTurn();
    this.state.phase = this.deps.config.background ? "toured" : "done";
    this.deps.changed(true, true);
    if (!this.deps.config.background) return;
    await this.deps.port.tourEnded(this.deps.tileId).catch(() => {});
    await this.refreshRun();
  }

  async startFindings(): Promise<void> {
    if (this.state.phase !== "toured" || this.runState.status !== "ready") return;
    // Again: the notice that the tour ended may not have arrived before.
    await this.deps.port.tourEnded(this.deps.tileId).catch(() => {});
    let found;
    try {
      found = await this.deps.port.findings(this.deps.tileId);
    } catch (e) {
      this.runState = { status: "failed", error: message(e) };
      this.deps.changed();
      return;
    }
    if (this.state.phase !== "toured") return;
    this.state.findings = sortFindings(found).map((f) => ({ ...f, verdict: null, reason: "", draft: "", decision: null }));
    this.state.phase = "findings";
    this.deps.changed(true, true);
    this.deps.sendPrompt(this.findingsPrompt());
  }

  private findingsPrompt(): string {
    return findingsPrompt(this.state.findings.filter((f) => f.decision === null), this.state.comments.filter((c) => c.findingId === null));
  }

  /** Goes on with a tour that stopped (a Stop, a restart). */
  resumeTour(): void {
    if (!this.set) return;
    if (this.state.phase === "findings") this.deps.sendPrompt(this.findingsPrompt());
    else if (this.state.phase === "tour" && !this.state.plan?.accepted) this.deps.sendPrompt(tourPrompt(this.deps.config.target, this.set));
    else if (this.state.phase === "tour") this.deps.sendPrompt(`Go on with the tour from where it stopped. Its plan: ${JSON.stringify(this.state.plan!.chapters)}. Already shown: ${this.set.shown.join(", ") || "nothing"}.`);
  }

  decide(id: string, decision: "comment" | "dismissed", text?: string): void {
    const f = this.state.findings.find((x) => x.id === id);
    if (!f) return;
    const existing = this.state.comments.find((c) => c.findingId === id);
    // What is on the PR, or on its way there, isn't taken back.
    if (existing && (existing.status === "posted" || existing.status === "posting")) return;
    if (decision === "comment") {
      const words = (text ?? f.draft).trim();
      if (!words) return;
      if (existing) this.editComment(existing.id, words);
      else this.addComment(id, f.path, { side: "new", startLine: f.startLine, endLine: f.endLine }, words);
    } else if (existing) this.state.comments = this.state.comments.filter((c) => c !== existing);
    this.state.findings = this.state.findings.map((x) => (x.id === id ? { ...x, decision } : x));
    this.deps.changed(true);
    if (this.current === id) this.deps.submit(decision === "comment" ? "I'll comment on this one. Next." : "I dismiss this one. Next.");
  }

  /** A note of your own on lines of what the editor shows. */
  addNote(note: { path: string; displayed: string; startLine: number; endLine: number; text: string }): void {
    if (!this.set || !note.text.trim()) return;
    this.addComment(null, note.path, this.set.anchor(note.path, note.displayed, note.startLine, note.endLine), note.text.trim());
    this.deps.changed(true);
  }

  private addComment(findingId: string | null, path: string, at: LineAnchor, text: string): void {
    const placement = this.set ? placementFor(this.deps.config.target.provider, this.set, path, at) : "line";
    const ids = new Set(this.state.comments.map((c) => c.id));
    let id: string;
    do id = `c${++this.seq}`;
    while (ids.has(id));
    this.state.comments = [...this.state.comments, { id, findingId, path, ...at, placement, text: withPlace(text, path, at, placement), approved: false, status: "draft", error: null, url: null }];
  }

  private updateComment(id: string, change: Partial<ReviewComment>): void {
    this.state.comments = this.state.comments.map((c) => (c.id === id ? { ...c, ...change } : c));
  }

  private openComment(id: string): ReviewComment | undefined {
    return this.state.comments.find((c) => c.id === id && c.status !== "posting" && c.status !== "posted");
  }

  editComment(id: string, text: string): void {
    const c = this.openComment(id);
    if (!c || c.text === text) return;
    this.updateComment(id, { text, approved: false });
    this.deps.changed(true);
  }

  approve(id: string, on: boolean): void {
    const c = this.openComment(id);
    if (!c || (on && !c.text.trim())) return;
    this.updateComment(id, { approved: on });
    this.deps.changed(true);
  }

  removeComment(id: string): void {
    const c = this.openComment(id);
    if (!c) return;
    this.state.comments = this.state.comments.filter((x) => x.id !== id);
    if (c.findingId) this.state.findings = this.state.findings.map((f) => (f.id === c.findingId ? { ...f, decision: "dismissed" } : f));
    this.deps.changed(true);
  }

  /** Posts what you approved, one by one, with the text you approved. */
  async postApproved(): Promise<void> {
    if (this.posting || (this.state.phase !== "done" && this.state.phase !== "findings" && this.state.phase !== "toured")) return;
    this.posting = true;
    const { port, root, config } = this.deps;
    try {
      for (const { id } of this.state.comments.filter((c) => c.approved)) {
        const c = this.openComment(id);
        if (!c?.approved) continue;
        this.updateComment(id, { status: "posting", error: null });
        this.deps.changed(true, true);
        try {
          const { path, side, startLine, endLine, placement, text } = c;
          const url = await port.post(root, config.target, { path, side, startLine, endLine, placement, text });
          this.updateComment(id, { status: "posted", url });
        } catch (e) {
          const why = message(e);
          if (why.includes(LINE_REFUSED) && c.placement === "line") {
            this.updateComment(id, { status: "draft", approved: false, placement: "file", text: withPlace(c.text, c.path, c, "file"), error: "GitHub doesn't take a comment on this line, so it goes on the file. Approve the new text." });
          } else this.updateComment(id, { status: "failed", approved: false, error: why });
        }
        this.deps.changed(true, true);
      }
    } finally {
      this.posting = false;
      this.deps.changed();
    }
  }

  /** Your answer to a command the agent wants to run. */
  answerCommand(run: boolean): void {
    if (this.command === null) return;
    this.commandAllowed = run;
    this.deps.submit(run ? "Yes, run it." : "No, don't run it.");
  }

  // ---- the narrator's tools ----

  async call(name: string, a: Args): Promise<string> {
    const set = this.set;
    if (!set) return "ERROR: the PR's changes aren't loaded.";
    const tools = this.deps.tools();
    try {
      switch (name) {
        case "say":
          return await tools.say({ text: str(a, "text") });
        case "ask_navigator":
          return await tools.askNavigator({ question: str(a, "question") });
        case "show_file": {
          const path = str(a, "path");
          const file = set.file(path);
          return await tools.showFile({ path, startLine: num(a, "start_line"), endLine: num(a, "end_line"), explanation: str(a, "explanation"), ...(file ? { original: file.before } : {}) });
        }
        case "list_changes": {
          const page = set.outline(Math.max(0, num(a, "from") ?? 0));
          return page.next === null ? page.text : `${page.text}\n(more: list_changes from=${page.next})`;
        }
        case "read_changes": {
          const { ids, unknown } = set.resolve(list(a.ids));
          if (unknown.length > 0 || ids.length === 0) return `ERROR: ${unknown.length > 0 ? `no such changes: ${unknown.join(", ")}` : "give some ids"}. list_changes has the ids.`;
          return set.read(ids);
        }
        case "read_pr":
          return prText(await this.deps.port.text(this.deps.root, this.deps.config.target));
        case "git_history":
          return await this.deps.port.history(this.deps.root, historyRequest(a));
        case "run_command":
          return await this.runCommand(str(a, "command"), str(a, "explanation"));
        case "propose_tour":
          return await this.proposeTour(set, a);
        case "show_changes":
          return await this.showChanges(set, a);
        case "finish_tour":
          return await this.finishTour(set);
        case "show_finding":
          return await this.showFinding(set, a);
        case "finish_findings":
          return this.finishFindings();
        default:
          return `ERROR: ${name} isn't available in a review: you can't change files.`;
      }
    } catch (e) {
      return `ERROR: ${message(e)}`;
    }
  }

  private async proposeTour(set: ChangeSet, a: Args): Promise<string> {
    if (this.state.phase !== "tour") return "ERROR: the tour is over.";
    if (this.state.plan?.accepted) return "ERROR: the tour has started. Go on with it.";
    const raw = Array.isArray(a.chapters) ? (a.chapters as Args[]) : [];
    if (raw.length === 0) return "ERROR: give at least one chapter.";
    const seen = new Set<string>();
    const chapters: TourChapter[] = [];
    for (const ch of raw) {
      const part = (k: string): string[] => {
        const { ids, unknown } = set.resolve(list(ch[k]));
        if (unknown.length > 0) throw new Error(`no such changes: ${unknown.join(", ")}. list_changes has the ids.`);
        const again = ids.filter((id) => seen.has(id));
        if (again.length > 0) throw new Error(`in two places: ${again.join(", ")}. Each change goes in one chapter, key or routine.`);
        for (const id of ids) seen.add(id);
        return ids;
      };
      const title = str(ch, "title");
      if (!title) throw new Error("every chapter needs a title.");
      const key = part("key");
      // Generated files never play as key, whatever the agent says.
      const typed = key.filter((id) => !set.change(id)!.generated);
      chapters.push({ title, key: typed, routine: [...key.filter((id) => !typed.includes(id)), ...part("routine")] });
    }
    this.state.plan = { chapters, summary: str(a, "left_out"), minutes: estimateMinutes(set, chapters, this.deps.speed()), accepted: false };
    this.deps.changed(true);
    const words = await this.deps.tools().waitForNavigator("propose_tour", str(a, "say"), PLAN_QUESTION);
    if (words === null) return ABORTED_RESULT;
    if (!this.state.plan.accepted && /^(start|go|yes|ok|okay|sure)\b[^?]{0,20}$/i.test(words)) this.acceptPlan();
    if (this.state.plan.accepted) return "The user started the tour. Show the chapters in order with show_changes, then call finish_tour.";
    return `The user didn't start it yet. Their words: "${words}". Do what they ask, then call propose_tour again.`;
  }

  private async showChanges(set: ChangeSet, a: Args): Promise<string> {
    if (this.state.phase === "tour" && !this.state.plan?.accepted) return "ERROR: the user hasn't started the tour. Call propose_tour first.";
    const { ids, unknown } = set.resolve(list(a.ids));
    if (unknown.length > 0 || ids.length === 0) return `ERROR: ${unknown.length > 0 ? `no such changes: ${unknown.join(", ")}` : "give some ids"}. list_changes has the ids.`;
    const fresh = ids.filter((id) => !set.isShown(id));
    if (fresh.length === 0) return "ERROR: those changes are already on screen. Use show_file to point at them.";
    const explanation = str(a, "explanation");
    if (!explanation) return "ERROR: explanation is empty.";
    const byPath = new Map<string, PrChange[]>();
    for (const id of fresh) {
      const c = set.change(id)!;
      byPath.set(c.path, [...(byPath.get(c.path) ?? []), c]);
    }
    const key = a.kind === "key";
    const steps = [...byPath].map(([path, changes]): PlayedChange => {
      // Half typed before: it goes on from there, with whatever else was asked for.
      const partial = this.partial.get(path);
      const mine = [...new Set([...(partial?.ids ?? []), ...changes.map((c) => c.id)])];
      const file = set.file(path)!;
      const opaque = changes[0]!.kind === "opaque" && (file.binary || file.tooBig);
      return {
        ids: mine,
        path,
        from: opaque ? OPAQUE_TEXT : (partial?.content ?? set.content(path)),
        to: opaque ? OPAQUE_TEXT : set.content(path, mine),
        original: opaque ? OPAQUE_TEXT : file.before,
        ...(changes[0]!.kind === "delete" ? { removed: true } : {}),
        title: str(a, "title"),
        typed: (key || partial !== undefined) && changes.every((c) => !c.generated),
        onShown: () => {
          this.partial.delete(path);
          set.markShown(mine);
          this.deps.changed(true);
        },
        onPartial: (content) => this.partial.set(path, { ids: mine, content }),
      };
    });
    return this.deps.tools().playChanges(steps, explanation, () => {
      const now = set.coverage();
      return `Shown: ${steps.flatMap((s) => s.ids).join(", ")}. The user has now seen ${now.shownLines} of ${now.totalLines} changed lines.`;
    });
  }

  private async finishTour(set: ChangeSet): Promise<string> {
    if (this.state.phase !== "tour") return "ERROR: the tour is over already.";
    if (!this.state.plan?.accepted) return "ERROR: the user hasn't started the tour. Call propose_tour first.";
    const planned = this.state.plan.chapters.flatMap((c) => [...c.key, ...c.routine]).filter((id) => !set.isShown(id));
    if (planned.length > 0) return `ERROR: the plan's changes weren't all shown: ${planned.slice(0, 40).join(", ")}. Show them first (several routine ones can go in one call).`;
    await this.endTour(true);
    return "The tour is over. The app lists what was skipped. Say a short closing sentence, then end your turn; the user can still ask questions.";
  }

  private async showFinding(set: ChangeSet, a: Args): Promise<string> {
    if (this.state.phase !== "findings") return "ERROR: the findings tour hasn't started.";
    const id = str(a, "id");
    const f = this.state.findings.find((x) => x.id === id);
    if (!f) return `ERROR: no such finding: ${id}.`;
    if (f.decision !== null) return `The user already decided on ${id}. Go on with the next one.`;
    const tools = this.deps.tools();
    const inPr = set.file(f.path);
    if (f.verdict === null) {
      const verdict = a.verdict;
      if (verdict !== "confirmed" && verdict !== "doubted") return "ERROR: verdict must be confirmed or doubted, from your own check of the code.";
      const explanation = str(a, "explanation");
      if (!explanation) return "ERROR: explanation is empty.";
      const at = `${this.deps.root.replace(/\/+$/, "")}/${f.path}`;
      const content = inPr ? (inPr.after ?? OPAQUE_TEXT) : ((await this.deps.io().readFile(at).catch(() => null))?.content ?? OPAQUE_TEXT);
      this.state.findings = this.state.findings.map((x) => (x.id === id ? { ...x, verdict, reason: str(a, "reason"), draft: str(a, "comment") || `${f.problem}\n\n${f.suggestion}`.trim() } : x));
      this.current = id;
      this.deps.changed(true);
      const shown = await tools.showSpot({ path: f.path, content, ...(inPr ? { original: inPr.before } : {}), startLine: f.startLine, endLine: f.endLine, title: f.title, explanation });
      // Decided while it was still being explained.
      if (this.decided(id)) return this.afterDecision(id);
      if (shown !== "shown") {
        this.current = null;
        return shown.startsWith("INTERRUPTED") ? `${shown} Answer with say, then call show_finding for ${id} again.` : shown;
      }
    } else {
      this.current = id;
      this.deps.changed();
      await tools.showFile({ path: f.path, startLine: f.startLine, endLine: f.endLine, ...(inPr ? { original: inPr.before } : {}) });
      if (this.decided(id)) return this.afterDecision(id);
    }
    const words = await tools.waitForNavigator("show_finding", "", FINDING_QUESTION);
    this.current = null;
    this.deps.changed();
    if (this.decided(id)) return this.afterDecision(id);
    if (words === null) return ABORTED_RESULT;
    return `The user hasn't decided yet. Their words: "${words}". Answer with say, then call show_finding for ${id} again.`;
  }

  private decided(id: string): boolean {
    return this.state.findings.some((f) => f.id === id && f.decision !== null);
  }

  private afterDecision(id: string): string {
    this.current = null;
    this.deps.changed();
    const next = this.state.findings.find((f) => f.decision === null);
    return `The user decided on ${id}. ${next ? `Go on with ${next.id}.` : "That was the last one: call finish_findings."}`;
  }

  private finishFindings(): string {
    if (this.state.phase !== "findings") return "ERROR: the findings tour hasn't started.";
    const left = this.state.findings.filter((f) => f.decision === null).map((f) => f.id);
    if (left.length > 0) return `ERROR: not gone through yet: ${left.join(", ")}. Show each one, also those you doubt.`;
    this.state.phase = "done";
    this.deps.changed(true, true);
    const kept = this.state.comments.length;
    return `The findings tour is over. ${kept === 0 ? "The user kept no comments." : `The user has ${kept} ${kept === 1 ? "comment" : "comments"} in their list, to approve and post.`} Say a short closing sentence, then end your turn.`;
  }

  private async runCommand(command: string, explanation: string): Promise<string> {
    if (!command) return "ERROR: command is empty.";
    const writes = fileWritingReason(command);
    if (writes) return `REFUSED: ${writes} A review never changes the PR's files.`;
    this.command = command;
    this.commandAllowed = false;
    this.deps.changed();
    const words = await this.deps.tools().waitForNavigator("run_command", explanation, `Run this in the PR's worktree?\n${command}`);
    this.command = null;
    this.deps.changed();
    if (words === null) return ABORTED_RESULT;
    // Only the button runs it: nothing the PR says, and no loose word, does.
    if (!this.commandAllowed) return `NOT RUN. The user's words: "${words}".`;
    this.commandAllowed = false;
    return this.deps.tools().runCommand({ command, explanation: "" });
  }
}

function prText(t: { title: string; description: string; comments: Array<{ author: string; path: string | null; line: number | null; text: string }> }): string {
  const comments = t.comments.map((c) => `- ${c.author}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ""}` : ""}: ${c.text}`);
  return `# ${t.title}\n\n${t.description || "(no description)"}\n\n## Comments\n${comments.join("\n") || "(none)"}`;
}

function historyRequest(a: Args): HistoryRequest {
  const path = str(a, "path");
  switch (a.action) {
    case "log":
      return { action: "log", ...(path ? { path } : {}), count: num(a, "count") ?? 20 };
    case "show":
      if (!str(a, "rev")) throw new Error("show needs rev.");
      return { action: "show", rev: str(a, "rev"), ...(path ? { path } : {}) };
    case "blame":
      if (!path) throw new Error("blame needs path.");
      return { action: "blame", path, startLine: num(a, "start_line"), endLine: num(a, "end_line") };
    default:
      throw new Error("action must be log, show or blame.");
  }
}
