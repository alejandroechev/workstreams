/**
 * Topics, first messages and asks for the in-memory backend (ADR 063). The
 * rules are the database's and `handoff.rs`'s; those are the real thing, this
 * is enough of them for the app to run and be tested without it.
 */
import { headline, isArchived, type LogEntry, type Tag, type Topic, type TopicLink } from "../domain/topics";
import { agentTile, type AgentAsk, type ExistingWorktree, type FinishProposal, type StartedWorkstream, type StartOptions, type StartPreview } from "../domain/start-workstream";
import { folderSlug } from "../companion/folders";
import type { Project, Tile, TileType, Workstream } from "../domain/types";
import type { PipelineConfig } from "../domain/pipelines";
import type { ReviewTarget } from "../domain/pair-pilot/review/types";

const LOG_WORDS = 2000;
const HEADLINES = 20;

export interface TopicsHost {
  workstreams(): Workstream[];
  projects(): Project[];
  tiles(workstreamId: string): Tile[];
  addWorkstream(name: string, directory: string, over: Partial<Workstream>): Workstream;
  addTile(workstreamId: string, type: TileType, title: string, config: string): Promise<Tile>;
  emit(event: string, payload?: unknown): void;
  /** Checks a start's pipeline, before anything is made (ADR 064). */
  pipelineFor?(options: StartOptions): Promise<PipelineConfig | null>;
  /** Stores a new workstream's pipeline, then starts or schedules it. */
  applyPipeline?(workstreamId: string, config: PipelineConfig, options: StartOptions): Promise<void>;
  /** The PR a link names and its repository (ADR 069); throws as `pr_review::lookup` does. */
  reviewFor?(url: string): { projectId: string; target: ReviewTarget };
  /** The PR's worktree was made: its files are there. */
  reviewStarted?(directory: string): void;
  /** Archived by Finish: its schedule pauses and its run stops (`pipelines::stop_for_workstream`). */
  archived?(workstreamId: string): void;
}

export class MemoryTopics {
  private topics = new Map<string, Topic>();
  private tags = new Map<string, Tag>();
  private logs = new Map<string, LogEntry[]>();
  private asks = new Map<string, AgentAsk>();
  private startPrompts = new Map<string, string>();
  private next = 1;
  /** Sessions a test says are mid-turn. */
  readonly busySessions = new Set<string>();
  /** Tiles whose process has exited. */
  readonly endedTiles = new Set<string>();
  /** What a test wants the next full fork to fail with. */
  forkError: string | null = null;
  /** Files with uncommitted changes, by folder. */
  readonly uncommitted = new Map<string, number>();

  constructor(private readonly host: TopicsHost) {}

  private id(prefix: string): string {
    return `${prefix}-${this.next++}`;
  }

  private topic(id: string): Topic {
    const topic = this.topics.get(id);
    if (!topic) throw new Error(`No topic with id ${id}`);
    return topic;
  }

  private workstream(id: string): Workstream {
    const ws = this.host.workstreams().find((w) => w.id === id);
    if (!ws) throw new Error(`No workstream with id ${id}`);
    return ws;
  }

  list(): Topic[] {
    return [...this.topics.values()].map((t) => ({
      ...t, tag_ids: [...t.tag_ids], project_ids: [...t.project_ids], links: [...t.links], log_count: this.logs.get(t.id)?.length ?? 0,
    }));
  }

  create(name: string, projectId: string | null = null, id = this.id("topic")): Topic {
    const topic: Topic = {
      id, name: named("topic", name), status: "active", default_project_id: projectId, tag_ids: [],
      project_ids: projectId ? [projectId] : [], links: [], log_count: 0,
    };
    this.topics.set(id, topic);
    return topic;
  }

  /** Another request may have made the topic meanwhile. */
  private reuseOrCreate(name: string, projectId: string | null, activeOnly = false): Topic {
    const same = [...this.topics.values()].filter((t) => t.name.trim().toLowerCase() === name.trim().toLowerCase());
    return same.find((t) => t.status === "active") ?? (activeOnly ? undefined : same[0]) ?? this.create(name, projectId);
  }

  /** As the `workstreams_need_a_topic` trigger: a workstream without one gets its own. */
  own(workstreamId: string, name: string, projectId: string | null): string {
    return this.create(name || "Workstream", projectId, `topic-${workstreamId}`).id;
  }

  /** As the triggers on workstreams: called after any change to one's topic, status or existence. */
  settle(topicId: string): void {
    const topic = this.topics.get(topicId);
    if (!topic) return;
    const members = this.host.workstreams().filter((w) => w.topic_id === topicId);
    const known = (this.logs.get(topicId)?.length ?? 0) > 0;
    if (members.some((w) => !isArchived(w))) topic.status = "active";
    else if (members.length === 0 && !known) this.topics.delete(topicId);
    // Its last active workstream went: archived, log or not, and out of every list.
    else if (members.length > 0) topic.status = "archived";
  }

  renamed(ws: Workstream, before: string): void {
    const topic = this.topics.get(ws.topic_id);
    if (topic?.name === before && this.host.workstreams().filter((w) => w.topic_id === ws.topic_id).length === 1) topic.name = ws.name;
  }

  rename(id: string, name: string): void {
    this.topic(id).name = named("topic", name);
  }

  setArchived(id: string, archived: boolean): void {
    if (archived && this.host.workstreams().some((w) => w.topic_id === id && !isArchived(w))) throw new Error("Archive its workstreams first.");
    this.topic(id).status = archived ? "archived" : "active";
  }

  move(workstreamId: string, topicId: string): void {
    this.topic(topicId);
    const ws = this.workstream(workstreamId);
    const before = ws.topic_id;
    ws.topic_id = topicId;
    this.settle(before);
    this.settle(topicId);
  }

  listTags(): Tag[] {
    return [...this.tags.values()].map((t) => ({ ...t }));
  }

  private findTag(name: string): Tag | undefined {
    return [...this.tags.values()].find((t) => t.name.toLowerCase() === name.trim().toLowerCase());
  }

  createTag(name: string): Tag {
    const existing = this.findTag(name);
    if (existing) return { ...existing };
    const tag = { id: this.id("tag"), name: named("tag", name) };
    this.tags.set(tag.id, tag);
    return { ...tag };
  }

  renameTag(id: string, name: string): void {
    const clash = this.findTag(name);
    if (clash && clash.id !== id) throw new Error(`A tag named ${clash.name} already exists`);
    const tag = this.tags.get(id);
    if (tag) tag.name = named("tag", name);
  }

  deleteTag(id: string): void {
    this.tags.delete(id);
    for (const topic of this.topics.values()) topic.tag_ids = topic.tag_ids.filter((t) => t !== id);
  }

  setTags(topicId: string, tagIds: string[]): void {
    this.topic(topicId).tag_ids = [...new Set(tagIds)];
  }

  setRepos(topicId: string, projectIds: string[]): void {
    const topic = this.topic(topicId);
    topic.project_ids = [...new Set(projectIds)];
    if (topic.default_project_id && !topic.project_ids.includes(topic.default_project_id)) topic.default_project_id = null;
  }

  addRepo(topicId: string, projectId: string): void {
    const topic = this.topic(topicId);
    if (!topic.project_ids.includes(projectId)) topic.project_ids.push(projectId);
    topic.default_project_id ??= projectId;
  }

  setAutoRemember(topicId: string, on: boolean): void {
    this.topic(topicId).auto_remember = on;
  }

  setDefaultRepo(topicId: string, projectId: string | null): void {
    if (projectId) this.addRepo(topicId, projectId);
    this.topic(topicId).default_project_id = projectId;
  }

  addLink(topicId: string, title: string, url: string): TopicLink {
    const topic = this.topic(topicId);
    const address = url.trim();
    if (!/^https?:\/\//.test(address)) throw new Error("A link needs an http:// or https:// address");
    const existing = topic.links.find((l) => l.url === address);
    if (existing) return existing;
    const link = { id: this.id("link"), title: title.trim() || address, url: address };
    topic.links.push(link);
    return link;
  }

  removeLink(id: string): void {
    for (const topic of this.topics.values()) topic.links = topic.links.filter((l) => l.id !== id);
  }

  listLog(topicId: string): LogEntry[] {
    const log = this.logs.get(topicId) ?? [];
    return log.map((e) => ({
      ...e, replaced_by: log.filter((n) => n.replaces === e.number && !n.erased).pop()?.number ?? null,
    }));
  }

  addLog(topicId: string, text: string, replaces: number | null = null, workstreamId: string | null = null): LogEntry {
    this.topic(topicId);
    if (!text.trim()) throw new Error("A log entry needs some text");
    const log = this.logs.get(topicId) ?? [];
    if (replaces !== null && !log.some((e) => e.number === replaces)) throw new Error(`There is no entry #${replaces} to replace`);
    const entry: LogEntry = {
      number: log.length + 1, text: text.trim(), replaces, replaced_by: null, author_workstream_id: workstreamId,
      author_name: workstreamId ? this.workstream(workstreamId).name : null,
      created_at: String(Math.floor(Date.now() / 1000)), erased: false,
    };
    this.logs.set(topicId, [...log, entry]);
    return { ...entry };
  }

  eraseLog(topicId: string, number: number): void {
    const entry = this.logs.get(topicId)?.find((e) => e.number === number && !e.erased);
    if (!entry) throw new Error(`There is no entry #${number} to erase`);
    entry.text = null;
    entry.erased = true;
  }

  // ── Starting ────────────────────────────────────────────────────────

  private sessionOf(workstreamId: string, tileId?: string): string | null {
    return agentTile(this.host.tiles(workstreamId), tileId)?.sessionId ?? null;
  }

  private place(options: StartOptions): { place: StartPreview["place"]; project: Project | null } {
    const find = (id: string | null | undefined) => this.host.projects().find((p) => p.id === id) ?? null;
    const parent = options.parentWorkstreamId ? this.workstream(options.parentWorkstreamId) : null;
    const parents = find(parent?.project_id);
    let project = parents;
    if (options.projectId) project = find(options.projectId);
    else if (options.place === "folder") project = null;
    else if (options.topicId && options.topicId !== parent?.topic_id) project = find(this.topic(options.topicId).default_project_id);
    else if (options.newTopic) project = this.host.projects().find((p) => p.name.toLowerCase() === options.newTopic!.trim().toLowerCase()) ?? parents;
    const place = options.place ?? (!project ? "folder" : project.id === parents?.id ? "worktree" : "repo");
    if (place !== "folder" && !project) throw new Error("Choose a repository for the new workstream.");
    if (place === "existing" && !options.worktreePath?.trim()) throw new Error("Choose one of the repository's worktrees.");
    return { place, project: place === "folder" ? null : project };
  }

  /** Existing worktrees by repository directory (`git worktree list` in the native app). */
  readonly worktrees = new Map<string, ExistingWorktree[]>();

  repoWorktrees(projectId: string): ExistingWorktree[] {
    const project = this.host.projects().find((p) => p.id === projectId);
    if (!project) throw new Error(`No repository matches ${projectId}`);
    return structuredClone(this.worktrees.get(project.directory) ?? []);
  }

  preview(options: StartOptions): StartPreview {
    const parent = options.parentWorkstreamId ? this.workstream(options.parentWorkstreamId) : null;
    const { place, project } = this.place(options);
    const same = place === "repo" && project?.directory === parent?.directory;
    return {
      place, projectId: project?.id ?? null,
      topicId: options.topicId ?? (options.newTopic ? null : parent?.topic_id ?? null),
      leftBehind: parent?.directory && !same ? this.uncommitted.get(parent.directory) ?? 0 : 0,
    };
  }

  /** As `handoff::start_review`: the PR's worktree, in Pairing, with the review in the tile's config. */
  private async startReview(options: StartOptions): Promise<StartedWorkstream> {
    const review = options.review!;
    const found = this.host.reviewFor?.(review.url);
    if (!found) throw new Error("PRs can't be reviewed here.");
    const project = this.host.projects().find((p) => p.id === found.projectId)!;
    const { target } = found;
    const name = `Review: ${target.title}`;
    const directory = `${project.directory}-review-pr-${target.prId}`;
    this.host.reviewStarted?.(directory);
    const topicId = options.topicId ?? (options.newTopic ? this.reuseOrCreate(options.newTopic, project.id).id : undefined);
    const ws = this.host.addWorkstream(name, directory, { project_id: project.id, workstream_type: "worktree", ...(topicId ? { topic_id: topicId } : {}) });
    const tile = await this.host.addTile(ws.id, "pair_pilot", name, JSON.stringify({ pair: { task: `Review PR ${target.prId}: ${target.title}`, review: { target, background: review.background, models: review.models } } }));
    ws.mode = "pairing";
    this.host.emit("state-changed", { entity: "workstream", id: ws.id, action: "started" });
    return { workstreamId: ws.id, tileId: tile.id, topicId: ws.topic_id, name, topic: this.topic(ws.topic_id).name, directory, branch: null };
  }

  async start(options: StartOptions): Promise<StartedWorkstream> {
    if (options.review) return this.startReview(options);
    if (!options.goal.trim()) throw new Error("Say what the new workstream is for.");
    const parent = options.parentWorkstreamId ? this.workstream(options.parentWorkstreamId) : null;
    const session = parent && this.sessionOf(parent.id, options.parentTileId);
    const { place, project } = this.place(options);
    if (options.mode === "fork") {
      const error = session ? this.forkError : "This workstream has no saved Copilot conversation to copy.";
      if (error) {
        throw new Error(error);
      }
    }
    const workMode = options.workMode ?? "conversation";
    if (!["conversation", "pairing", "pipeline"].includes(workMode)) throw new Error(`Unknown mode “${workMode}”: conversation, pairing or pipeline.`);
    const pipeline = (await this.host.pipelineFor?.(options)) ?? null;
    const name = options.name?.trim() || autoName(options.goal);
    const slug = folderSlug(name);
    const existing = place === "existing" ? this.repoWorktrees(project!.id).find((w) => w.path === options.worktreePath?.trim()) : null;
    if (place === "existing" && !existing) throw new Error(`${options.worktreePath} isn't one of ${project!.name}'s worktrees.`);
    const branch = place === "worktree" ? `alejandroe/${slug}` : existing ? existing.branch : null;
    const directory = existing ? existing.path : place === "folder" ? `/home/user/Workstreams/${slug}` : place === "repo" ? project!.directory : `${project!.directory}-${slug}`;
    // A monitor template's thread goes to its topic (an active one with that name, else a new one).
    const templateTopic = pipeline?.template.topic?.trim();
    const topicId = templateTopic ? this.reuseOrCreate(templateTopic, null, true).id
      : options.topicId ?? (options.newTopic ? this.reuseOrCreate(options.newTopic, project?.id ?? null).id : parent?.topic_id);
    const ws = this.host.addWorkstream(name, directory, {
      project_id: project?.id ?? null, worktree_branch: branch, parent_id: parent?.id ?? null,
      workstream_type: place === "worktree" ? "worktree" : place === "existing" ? "import_worktree" : place === "repo" ? "base_repo" : "standalone",
      ...(topicId ? { topic_id: topicId } : {}),
    });
    const copy = options.mode === "fork" ? `${session}-fork-${this.next++}` : null;
    // The main tile of the mode it starts in (ADR 064), on the one session.
    const sessionConfig = { session_name: name, cwd: directory, pinned: true, is_resumed: !!copy, ...(copy ? { copilot_session_id: copy, resume_by_id: copy } : {}) };
    const tile = workMode === "pairing"
      ? await this.host.addTile(ws.id, "pair_pilot", name, JSON.stringify({ pair: { task: this.firstPrompt(options, ws, parent), ...(copy ? { sessionId: copy } : {}) } }))
      : await this.host.addTile(ws.id, workMode === "pipeline" ? "pipeline" : "copilot_session", name, JSON.stringify(sessionConfig));
    ws.mode = workMode;
    if (workMode === "conversation") this.startPrompts.set(tile.id, this.firstPrompt(options, ws, parent));
    if (pipeline) await this.host.applyPipeline?.(ws.id, pipeline, options);
    this.host.emit("state-changed", { entity: "workstream", id: ws.id, action: "started" });
    return { workstreamId: ws.id, tileId: tile.id, topicId: ws.topic_id, name, topic: this.topic(ws.topic_id).name, directory, branch };
  }

  private logSection(topicId: string): string | null {
    const current = this.listLog(topicId).filter((e) => !e.erased && e.replaced_by === null).reverse();
    if (current.length === 0) return null;
    const lines: string[] = [];
    let used = 0;
    for (const entry of current) {
      used += entry.text!.split(/\s+/).length + 4;
      if (used > LOG_WORDS) break;
      lines.push(`- #${entry.number}: ${entry.text}`);
    }
    const older = current.slice(lines.length);
    const more = older.length === 0 ? "" : [
      "\n\nOlder ones, in a line each. Read a whole one when you need it: `workstreams agent call topic.log before=<number + 1> limit=1`",
      ...older.slice(0, HEADLINES).map((e) => `- #${e.number}: ${headline(e.text!)}`),
      ...(older.length > HEADLINES ? [`${older.length - HEADLINES} even older: \`workstreams agent call topic.log before=${older[HEADLINES - 1].number}\``] : []),
    ].join("\n");
    return `## What we know about the topic "${this.topic(topicId).name}"\n${lines.join("\n")}${more}`;
  }

  private firstPrompt(options: StartOptions, ws: Workstream, parent: Workstream | null): string {
    if (options.mode === "fork") return `This is a full copy of the conversation in "${parent!.name}". Your working folder is now ${ws.directory}.\n\n## Goal\n${options.goal}`;
    const log = this.logSection(ws.topic_id);
    if (!parent && !log) return options.goal;
    return [`## Goal\n${options.goal}`, options.brief && `## Brief from the workstream you were started from\n${options.brief}`, log,
      parent && `You were started from the workstream "${parent.name}".`].filter(Boolean).join("\n\n");
  }

  giveContext(workstreamId: string, tileId: string): void {
    const log = this.logSection(this.workstream(workstreamId).topic_id);
    if (log) this.startPrompts.set(tileId, `${log}\n\nWait for my request.`);
  }

  setStartPrompt(tileId: string, prompt: string): void {
    this.startPrompts.set(tileId, prompt);
  }

  takeStartPrompt(tileId: string): string | null {
    this.endedTiles.delete(tileId);
    const prompt = this.startPrompts.get(tileId) ?? null;
    this.startPrompts.delete(tileId);
    return prompt;
  }

  waitingToStart(): string[] {
    return this.host.workstreams().filter((w) => !isArchived(w) && this.host.tiles(w.id).some((t) => this.startPrompts.has(t.id))).map((w) => w.id);
  }

  // ── Asks ────────────────────────────────────────────────────────────

  private addAsk(kind: AgentAsk["kind"], workstreamId: string, tileId: string | null, status: AgentAsk["status"], data: AgentAsk["data"], error: string | null = null): AgentAsk {
    const ask: AgentAsk = { id: this.id("ask"), kind, workstreamId, tileId, status, data, error };
    this.asks.set(ask.id, ask);
    this.host.emit("agent-asks");
    return ask;
  }

  private ask(id: string, from?: AgentAsk["status"][]): AgentAsk {
    const ask = this.asks.get(id);
    if (!ask || (from && !from.includes(ask.status))) throw new Error("That request was already handled or cancelled.");
    return ask;
  }

  listAsks(): AgentAsk[] {
    return structuredClone([...this.asks.values()]);
  }

  askForBrief(options: StartOptions): AgentAsk {
    if (!options.goal.trim()) throw new Error("Say what the new workstream is for.");
    const ask = this.addAsk("brief", options.parentWorkstreamId!, options.parentTileId ?? null, "waiting", { options, name: options.name || autoName(options.goal) });
    ask.data.prompt = `Please write a brief for a new workstream. Its goal: ${options.goal} ask=${ask.id}`;
    return structuredClone(ask);
  }

  askToFinish(workstreamId: string, tileId: string): AgentAsk {
    const open = [...this.asks.values()].find((a) => a.kind === "finish" && a.workstreamId === workstreamId);
    if (open) return structuredClone(open);
    const ask = this.addAsk("finish", workstreamId, tileId, "waiting", {});
    ask.data.prompt = `I'm finishing this workstream. ask=${ask.id}`;
    return structuredClone(ask);
  }

  markSending(id: string): void {
    this.ask(id, ["waiting"]).status = "sending";
  }

  markAsked(id: string): void {
    this.ask(id, ["sending"]).status = "asked";
  }

  queueAsk(id: string, tileId: string): boolean {
    if (this.startPrompts.has(tileId)) return false;
    const ask = this.ask(id, ["waiting", "sending"]);
    ask.status = "asked";
    this.setStartPrompt(tileId, ask.data.prompt!);
    return true;
  }

  fail(id: string, error: string): void {
    const ask = this.asks.get(id);
    if (ask) Object.assign(ask, { status: "failed", error });
    this.host.emit("agent-asks");
  }

  /** Turns run on the sessions of Pipeline and Pairing workstreams (`agent_turn.rs`). */
  readonly headlessTurns: { ask: string; sessionId: string; prompt: string }[] = [];

  private sessionOfTile(tileId: string): string | null {
    for (const ws of this.host.workstreams()) {
      const found = agentTile(this.host.tiles(ws.id), tileId);
      if (found) return found.sessionId;
    }
    return null;
  }

  headlessState(tileId: string): "busy" | "stopped" {
    return this.busySessions.has(this.sessionOfTile(tileId) ?? "") ? "busy" : "stopped";
  }

  runAsk(id: string): void {
    const ask = this.ask(id, ["waiting"]);
    if (this.headlessState(ask.tileId!) === "busy") return;
    const sessionId = this.sessionOfTile(ask.tileId!);
    if (!sessionId) throw new Error("Its agent hasn't run yet, so there is nobody to ask.");
    ask.status = "asked";
    this.headlessTurns.push({ ask: id, sessionId, prompt: ask.data.prompt! });
    this.host.emit("agent-asks");
  }

  dismiss(id: string): void {
    const ask = this.asks.get(id);
    if (ask?.tileId && this.startPrompts.get(ask.tileId) === ask.data.prompt) this.startPrompts.delete(ask.tileId);
    this.asks.delete(id);
  }

  /** What the agent's `ws.branch_off ask=… brief=…` does; without a brief, what "Start without a brief" does. */
  async startAsked(id: string, brief?: string): Promise<StartedWorkstream> {
    const ask = this.ask(id, ["waiting", "sending", "asked", "failed"]);
    ask.status = "working";
    try {
      const started = await this.start({ ...ask.data.options!, brief });
      this.asks.delete(id);
      return started;
    } catch (error) {
      Object.assign(ask, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      this.host.emit("agent-asks");
    }
  }

  /** What the agent's `ws.finish_proposal` does. */
  propose(id: string, proposal: FinishProposal): void {
    const ask = this.ask(id, ["waiting", "sending", "asked", "ready"]);
    ask.status = "ready";
    ask.data.proposal = proposal;
    this.host.emit("agent-asks");
  }

  finish(workstreamId: string, kept: FinishProposal): void {
    const ws = this.workstream(workstreamId);
    if (ws.status === "archived" || ws.status === "archiving") throw new Error("This workstream is already archived.");
    if (kept.links.some((l) => !/^https?:\/\//.test(l.url))) throw new Error("A link needs an http:// or https:// address");
    const links = kept.links.map((l) => (l.title.trim() ? `- ${l.title.trim()}: ${l.url.trim()}` : `- ${l.url.trim()}`));
    const entry = [kept.outcome.trim(), kept.brief.trim(), links.length > 0 ? `Links:\n${links.join("\n")}` : ""].filter(Boolean).join("\n\n");
    if (entry) this.addLog(ws.topic_id, entry, null, workstreamId);
    ws.outcome = kept.outcome.trim() || null;
    ws.status = "archived";
    this.settle(ws.topic_id);
    for (const ask of [...this.asks.values()]) if (ask.kind === "finish" && ask.workstreamId === workstreamId) this.asks.delete(ask.id);
    this.host.archived?.(workstreamId);
  }
}

function named(what: string, name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error(`A ${what} needs a name`);
  return trimmed;
}

/** As `handoff::auto_name`: the first words of what was typed. */
export function autoName(goal: string): string {
  let name = "";
  for (const word of goal.trim().split("\n")[0].split(/\s+/)) {
    if (name && name.length + word.length + 1 > 48) break;
    name = name ? `${name} ${word}` : word.slice(0, 48);
  }
  name = name.replace(/[.,;:!?]+$/, "");
  return name ? name[0].toUpperCase() + name.slice(1) : "New workstream";
}

