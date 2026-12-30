/** Topics and starting workstreams, as the app calls them (ADR 063). */
import { invoke } from "@tauri-apps/api/core";
import type { LogEntry, Tag, Topic, TopicLink } from "../domain/topics";
import type { AgentAsk, ExistingWorktree, FinishProposal, StartedWorkstream, StartOptions, StartPreview } from "../domain/start-workstream";
import type { MemoryTopics } from "./memory-topics";

export interface TopicsPort {
  list(): Promise<Topic[]>;
  create(name: string): Promise<Topic>;
  rename(id: string, name: string): Promise<void>;
  /** Refused while it has workstreams that aren't archived. */
  setArchived(id: string, archived: boolean): Promise<void>;
  /** A topic left empty goes, unless it has a log. */
  moveWorkstream(workstreamId: string, topicId: string): Promise<void>;
  listTags(): Promise<Tag[]>;
  /** Creates a tag, or returns the one with that name. */
  createTag(name: string): Promise<Tag>;
  renameTag(id: string, name: string): Promise<void>;
  deleteTag(id: string): Promise<void>;
  setTags(topicId: string, tagIds: string[]): Promise<void>;
  setRepos(topicId: string, projectIds: string[]): Promise<void>;
  setDefaultRepo(topicId: string, projectId: string | null): Promise<void>;
  /** Finish keeps the agent's brief without asking. */
  setAutoRemember(topicId: string, on: boolean): Promise<void>;
  addLink(topicId: string, title: string, url: string): Promise<TopicLink>;
  removeLink(id: string): Promise<void>;
  /** The whole log, oldest first. */
  listLog(topicId: string): Promise<LogEntry[]>;
  addLog(topicId: string, text: string, replaces?: number | null): Promise<LogEntry>;
  /** Removes an entry's text for good; its number stays. */
  eraseLog(topicId: string, number: number): Promise<void>;

  preview(options: StartOptions): Promise<StartPreview>;
  /** A repository's existing worktrees, for "Works in". */
  repoWorktrees(projectId: string): Promise<ExistingWorktree[]>;
  /** Starts a workstream now: a one-off or a full fork. */
  start(options: StartOptions): Promise<StartedWorkstream>;
  /** Gives a new session in a topic its log as the first message. */
  giveContext(workstreamId: string, tileId: string): Promise<void>;
  /** Workstreams whose agent still has to be started. */
  waitingToStart(): Promise<string[]>;

  listAsks(): Promise<AgentAsk[]>;
  askForBrief(options: StartOptions): Promise<AgentAsk>;
  askToFinish(workstreamId: string, tileId: string): Promise<AgentAsk>;
  /** Its prompt is about to be typed into a running session, then has been. */
  markSending(id: string): Promise<void>;
  markAsked(id: string): Promise<void>;
  /** Makes it the first message of its stopped session, unless that has one of its own to get. */
  queueAsk(id: string, tileId: string): Promise<boolean>;
  failAsk(id: string, error: string): Promise<void>;
  dismissAsk(id: string): Promise<void>;
  startWithoutBrief(id: string): Promise<StartedWorkstream>;
  /** Saves what was kept on the topic and archives the workstream. */
  finish(workstreamId: string, kept: FinishProposal): Promise<void>;
  /** Whether the agent of a tile's session can be asked something now. */
  agentState(tileId: string, sessionId: string): Promise<"idle" | "busy" | "stopped">;
  /** The same for a Pipeline or Pairing tile; `stopped` means `runAsk` can ask it. */
  headlessState(tileId: string): Promise<"busy" | "stopped">;
  /** Asks a Pipeline or Pairing agent in one turn on its session; in use after all, the ask waits. */
  runAsk(id: string): Promise<void>;
}

export const tauriTopics: TopicsPort = {
  list: () => invoke("list_topics"),
  create: (name) => invoke("create_topic", { name }),
  rename: (id, name) => invoke("rename_topic", { id, name }),
  setArchived: (id, archived) => invoke("set_topic_archived", { id, archived }),
  moveWorkstream: (workstreamId, topicId) => invoke("move_workstream_to_topic", { workstreamId, topicId }),
  listTags: () => invoke("list_tags"),
  createTag: (name) => invoke("create_tag", { name }),
  renameTag: (id, name) => invoke("rename_tag", { id, name }),
  deleteTag: (id) => invoke("delete_tag", { id }),
  setTags: (topicId, tagIds) => invoke("set_topic_tags", { topicId, tagIds }),
  setRepos: (topicId, projectIds) => invoke("set_topic_repos", { topicId, projectIds }),
  setAutoRemember: (topicId, on) => invoke("set_topic_auto_remember", { topicId, on }),
  setDefaultRepo: (topicId, projectId) => invoke("set_topic_default_repo", { topicId, projectId }),
  addLink: (topicId, title, url) => invoke("add_topic_link", { topicId, title, url }),
  removeLink: (id) => invoke("remove_topic_link", { id }),
  listLog: (topicId) => invoke("list_topic_log", { topicId }),
  addLog: (topicId, text, replaces = null) => invoke("add_topic_log", { topicId, text, replaces }),
  eraseLog: (topicId, number) => invoke("erase_topic_log", { topicId, number }),
  preview: (options) => invoke("preview_start", { options }),
  repoWorktrees: (projectId) => invoke("list_repo_worktrees", { projectId }),
  start: (options) => invoke("start_workstream", { options }),
  giveContext: (workstreamId, tileId) => invoke("give_topic_context", { workstreamId, tileId }),
  waitingToStart: () => invoke("workstreams_waiting_to_start"),
  listAsks: () => invoke("list_agent_asks"),
  askForBrief: (options) => invoke("ask_for_brief", { options }),
  askToFinish: (workstreamId, tileId) => invoke("ask_to_finish", { workstreamId, tileId }),
  markSending: (id) => invoke("mark_agent_sending", { id }),
  markAsked: (id) => invoke("mark_agent_asked", { id }),
  queueAsk: (id, tileId) => invoke("queue_agent_ask", { id, tileId }),
  failAsk: (id, error) => invoke("fail_agent_ask", { id, error }),
  dismissAsk: (id) => invoke("dismiss_agent_ask", { id }),
  startWithoutBrief: (id) => invoke("start_without_brief", { id }),
  finish: (workstreamId, kept) => invoke("finish_workstream", { workstreamId, kept }),
  agentState: (tileId, sessionId) => invoke("session_agent_state", { tileId, sessionId }),
  headlessState: (tileId) => invoke("headless_agent_state", { tileId }),
  runAsk: (id) => invoke("run_agent_ask", { id }),
};

export function memoryTopicsPort(memory: MemoryTopics): TopicsPort {
  return {
    list: async () => memory.list(),
    create: async (name) => memory.create(name),
    rename: async (id, name) => memory.rename(id, name),
    setArchived: async (id, archived) => memory.setArchived(id, archived),
    moveWorkstream: async (workstreamId, topicId) => memory.move(workstreamId, topicId),
    listTags: async () => memory.listTags(),
    createTag: async (name) => memory.createTag(name),
    renameTag: async (id, name) => memory.renameTag(id, name),
    deleteTag: async (id) => memory.deleteTag(id),
    setTags: async (topicId, tagIds) => memory.setTags(topicId, tagIds),
    setRepos: async (topicId, projectIds) => memory.setRepos(topicId, projectIds),
    setAutoRemember: async (topicId, on) => memory.setAutoRemember(topicId, on),
    setDefaultRepo: async (topicId, projectId) => memory.setDefaultRepo(topicId, projectId),
    addLink: async (topicId, title, url) => memory.addLink(topicId, title, url),
    removeLink: async (id) => memory.removeLink(id),
    listLog: async (topicId) => memory.listLog(topicId),
    addLog: async (topicId, text, replaces = null) => memory.addLog(topicId, text, replaces),
    eraseLog: async (topicId, number) => memory.eraseLog(topicId, number),
    preview: async (options) => memory.preview(options),
    repoWorktrees: async (projectId) => memory.repoWorktrees(projectId),
    start: (options) => memory.start(options),
    giveContext: async (workstreamId, tileId) => memory.giveContext(workstreamId, tileId),
    waitingToStart: async () => memory.waitingToStart(),
    listAsks: async () => memory.listAsks(),
    askForBrief: async (options) => memory.askForBrief(options),
    askToFinish: async (workstreamId, tileId) => memory.askToFinish(workstreamId, tileId),
    markSending: async (id) => memory.markSending(id),
    markAsked: async (id) => memory.markAsked(id),
    queueAsk: async (id, tileId) => memory.queueAsk(id, tileId),
    failAsk: async (id, error) => memory.fail(id, error),
    dismissAsk: async (id) => memory.dismiss(id),
    startWithoutBrief: (id) => memory.startAsked(id),
    finish: async (workstreamId, kept) => memory.finish(workstreamId, kept),
    agentState: async (tileId, sessionId) => (memory.endedTiles.has(tileId) ? "stopped" : memory.busySessions.has(sessionId) ? "busy" : "idle"),
    headlessState: async (tileId) => memory.headlessState(tileId),
    runAsk: async (id) => memory.runAsk(id),
  };
}
