import { describe, it, expect, vi, beforeEach } from "vitest";
import { TauriBackend } from "../tauri-backend";
import { tileGeneration } from "../../domain/tile-activity";

// Mock @tauri-apps/api/core
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

describe("TauriBackend", () => {
  let backend: TauriBackend;

  beforeEach(() => {
    invoke.mockReset();
    backend = new TauriBackend();
  });

  it("maps inbox configuration, listing and read state", async () => {
    invoke.mockResolvedValue({ items: [], repos: [] });
    expect(await backend.getPrInbox()).toEqual({ items: [], repos: [] });
    await backend.configurePrInbox("repo", "both");
    await backend.setPrInboxRead("notification", false);
    expect(invoke).toHaveBeenNthCalledWith(1, "get_pr_inbox");
    expect(invoke).toHaveBeenNthCalledWith(2, "configure_pr_inbox", { projectId: "repo", mode: "both" });
    expect(invoke).toHaveBeenNthCalledWith(3, "set_pr_inbox_read", { id: "notification", isRead: false });
    await backend.mutePrInboxEvent("notification");
    await backend.resetPrInboxMutes();
    expect(invoke).toHaveBeenNthCalledWith(4, "mute_pr_inbox_event", { id: "notification" });
    expect(invoke).toHaveBeenNthCalledWith(5, "reset_pr_inbox_mutes");
  });

  it("maps git_todo_commits", async () => {
    invoke.mockResolvedValue([]);
    await backend.gitTodoCommits("/r", "abc..HEAD", ["t1"]);
    expect(invoke.mock.calls).toEqual([["git_todo_commits", { directory: "/r", range: "abc..HEAD", ids: ["t1"] }]]);
  });

  it("forwards optional arguments when given and null defaults when omitted", async () => {
    invoke.mockResolvedValue([]);
    await backend.planningSetDraft([], []);
    await backend.updateProject("p1", { color: "#fff" });
    await backend.gitDiffFilesWithStatus("/r", "custom_branch", "main");
    invoke.mockResolvedValueOnce(["a", "b"]);
    await backend.gitDiffFileSides("/r", "f.ts", "custom_branch", "main");
    await backend.companionRevokeSession("t");
    await backend.relinkTileSession("t", "{}");
    await backend.setSessionAcceptanceStatus("s1", "t1", "pass", "looks fine");
    invoke.mockResolvedValueOnce({ workstream: { id: "w1" }, affected_tile_ids: ["t"] });
    await backend.changeWorkstreamWorktree("w1", "create_new", { directory: "/d", branchName: "b", folderName: "f", pullBaseFirst: true });
    expect(invoke.mock.calls).toEqual([
      ["planning_set_draft", { draft: [], base: [] }],
      ["update_project", { id: "p1", color: "#fff" }],
      ["git_diff_files_with_status", { directory: "/r", mode: "custom_branch", baseRef: "main" }],
      ["git_diff_file_sides", { directory: "/r", filePath: "f.ts", mode: "custom_branch", baseRef: "main" }],
      ["companion_revoke_session", { tileId: "t", requestId: null }],
      ["relink_tile_session", { tileId: "t", configJson: "{}", title: null }],
      ["set_session_acceptance_status", { sessionId: "s1", testId: "t1", status: "pass", notes: "looks fine" }],
      ["change_workstream_worktree", { wsId: "w1", mode: "create_new", directory: "/d", branchName: "b", folderName: "f", pullBaseFirst: true }],
    ]);
  });

  it("maps the Prompt image commands (ADR 048)", async () => {
    invoke.mockResolvedValue({ id: "a1" });
    await backend.diagramPromptImage("b1", "fox", "landscape", { elementId: "e", dataURL: "data:x" }, "medium");
    await backend.diagramImageStart("a1");
    await backend.diagramImageCancel("a1");
    expect(invoke).toHaveBeenNthCalledWith(1, "diagram_prompt_image", { boardId: "b1", prompt: "fox", shape: "landscape", quality: "medium", reference: { elementId: "e", dataURL: "data:x" } });
    expect(invoke).toHaveBeenNthCalledWith(2, "diagram_image_start", { id: "a1" });
    expect(invoke).toHaveBeenNthCalledWith(3, "diagram_image_cancel", { id: "a1" });
  });

  it("counts a tile's process changes on spawn and close (ADR 044)", async () => {
    invoke.mockResolvedValue(null);
    const start = tileGeneration("gen-tile");
    await backend.spawnCopilotSession("gen-tile", "/", null);
    await backend.closeTerminal("gen-tile");
    expect(tileGeneration("gen-tile")).toBe(start + 2);
  });

  it("maps the tile session and app message commands", async () => {
    invoke.mockResolvedValue([]);
    await backend.companionRevokeSession("t", "r1");
    await backend.sessionTurnState("sid");
    await backend.sessionHandoffState("sid");
    await backend.switchTileType("t", "pair_pilot", "{}");
    await backend.relinkTileSession("t", "{}", "New");
    expect(invoke.mock.calls).toEqual([
      ["companion_revoke_session", { tileId: "t", requestId: "r1" }],
      ["session_turn_state", { sessionId: "sid" }],
      ["session_handoff_state", { sessionId: "sid" }],
      ["switch_tile_type", { tileId: "t", tileType: "pair_pilot", configJson: "{}" }],
      ["relink_tile_session", { tileId: "t", configJson: "{}", title: "New" }],
    ]);
  });

  it("listProjects calls list_projects", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.listProjects();
    expect(invoke).toHaveBeenCalledWith("list_projects");
  });

  it("createProject passes name/directory/color", async () => {
    invoke.mockResolvedValueOnce({ id: "p1" });
    await backend.createProject("My", "/tmp", "#fff");
    expect(invoke).toHaveBeenCalledWith("create_project", {
      name: "My",
      directory: "/tmp",
      color: "#fff",
    });
  });

  it("updateProject passes id and updates", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateProject("p1", { name: "Renamed" });
    expect(invoke).toHaveBeenCalledWith("update_project", expect.objectContaining({ id: "p1", name: "Renamed" }));
  });

  it("updateProject maps copilot_command to the camelCase Rust arg", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateProject("p1", { copilot_command: "copilot --yolo" });
    expect(invoke).toHaveBeenCalledWith("update_project", { id: "p1", copilotCommand: "copilot --yolo" });
  });

  it("updateProject forwards an empty copilot_command (clear override)", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateProject("p1", { copilot_command: "" });
    expect(invoke).toHaveBeenCalledWith("update_project", { id: "p1", copilotCommand: "" });
  });

  it("updateProject forwards archived state", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateProject("p1", { archived: true });
    expect(invoke).toHaveBeenCalledWith("update_project", {
      id: "p1",
      archived: true,
    });
  });

  it("updateProject does not forward fields that update_project can't write", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateProject("p1", { git_remote: "https://x" } as never);
    expect(invoke).toHaveBeenCalledWith("update_project", { id: "p1" });
  });

  it("updateWorkstream passes id and updates", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateWorkstream("w1", { name: "Renamed", status: "blocked" });
    expect(invoke).toHaveBeenCalledWith("update_workstream", expect.objectContaining({ id: "w1", name: "Renamed", status: "blocked" }));
  });

  it("deleteProject passes id", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.deleteProject("p1");
    expect(invoke).toHaveBeenCalledWith("delete_project", { id: "p1" });
  });

  it("listWorkstreams calls list_workstreams", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.listWorkstreams();
    expect(invoke).toHaveBeenCalledWith("list_workstreams");
  });

  it("createWorkstream passes opts", async () => {
    invoke.mockResolvedValueOnce({ id: "w1" });
    await backend.createWorkstream("WS", "/dir", { projectId: "p1", workstreamType: "worktree", worktreeBranch: "branch" });
    expect(invoke).toHaveBeenCalledWith("create_workstream", {
      name: "WS",
      directory: "/dir",
      projectId: "p1",
      workstreamType: "worktree",
      worktreeBranch: "branch",
      topicId: null,
    });
  });

  it("createWorkstream works without opts", async () => {
    invoke.mockResolvedValueOnce({ id: "w1" });
    await backend.createWorkstream("WS", "/dir");
    expect(invoke).toHaveBeenCalledWith("create_workstream", expect.objectContaining({
      name: "WS",
      directory: "/dir",
    }));
  });

  it("updateLayout passes all fields when set", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateLayout("w1", {
      tile_order_json: "[]",
      fullscreen_tile_id: "t1",
      focused_tile_id: "t2",
      layout_mode: "vertical",
    });
    expect(invoke).toHaveBeenCalledWith("update_layout", expect.objectContaining({
      workstreamId: "w1",
      tileOrderJson: "[]",
      fullscreenTileId: "t1",
      focusedTileId: "t2",
      layoutMode: "vertical",
    }));
  });

  it("updateLayout omits undefined fields", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateLayout("w1", {});
    const call = invoke.mock.calls[0][1] as Record<string, unknown>;
    expect(call).not.toHaveProperty("tileOrderJson");
    expect(call).not.toHaveProperty("layoutMode");
    expect(call).toHaveProperty("workstreamId", "w1");
  });

  it("spawnTerminal omits undefined args", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.spawnTerminal("t1", "/cwd");
    expect(invoke).toHaveBeenCalledWith("spawn_terminal", expect.objectContaining({
      tileId: "t1",
      cwd: "/cwd",
    }));
  });

  it("updateTileConfig works without title", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateTileConfig("t1", '{"a":1}');
    expect(invoke).toHaveBeenCalledWith("update_tile_config", expect.objectContaining({
      tileId: "t1",
      configJson: '{"a":1}',
    }));
  });

  it("discoverCopilotConfig works without workstreamDir", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.discoverCopilotConfig();
    expect(invoke).toHaveBeenCalledWith("discover_copilot_config", { workstreamDir: null });
  });

  it("gitLog works without limit", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.gitLog("/dir");
    expect(invoke).toHaveBeenCalledWith("git_log", expect.objectContaining({ directory: "/dir" }));
  });

  it("createProject works without color", async () => {
    invoke.mockResolvedValueOnce({ id: "p1" });
    await backend.createProject("Name", "/dir");
    expect(invoke).toHaveBeenCalledWith("create_project", expect.objectContaining({
      name: "Name",
      directory: "/dir",
    }));
  });

  it("listTiles passes workstreamId", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.listTiles("w1");
    expect(invoke).toHaveBeenCalledWith("list_tiles", { workstreamId: "w1" });
  });

  it("createTile passes args", async () => {
    invoke.mockResolvedValueOnce({ id: "t1" });
    await backend.createTile("w1", "terminal", "Term", "{}");
    expect(invoke).toHaveBeenCalledWith("create_tile", expect.objectContaining({
      workstreamId: "w1",
      tileType: "terminal",
      title: "Term",
    }));
  });

  it("spawnTerminal passes args", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.spawnTerminal("t1", "/cwd", "pwsh.exe", ["arg1"], 24, 80);
    expect(invoke).toHaveBeenCalledWith("spawn_terminal", expect.objectContaining({
      tileId: "t1",
      cwd: "/cwd",
      command: "pwsh.exe",
      args: ["arg1"],
      rows: 24,
      cols: 80,
    }));
  });

  it("spawnCopilotSession passes resumeSessionId when provided", async () => {
    invoke.mockResolvedValueOnce(42);
    const pid = await backend.spawnCopilotSession("t1", "/cwd", "sid-abc", 24, 80);
    expect(pid).toBe(42);
    expect(invoke).toHaveBeenCalledWith("spawn_copilot_session", {
      tileId: "t1",
      cwd: "/cwd",
      resumeSessionId: "sid-abc",
      rows: 24,
      cols: 80,
      command: null,
      initialPrompt: null,
    });
  });

  it("spawnCopilotSession forwards an initial prompt for the phone companion", async () => {
    invoke.mockResolvedValueOnce(7);
    await backend.spawnCopilotSession("t1", "/cwd", null, 30, 120, "copilot --yolo", "List the files\nhere");
    expect(invoke).toHaveBeenCalledWith("spawn_copilot_session", expect.objectContaining({
      initialPrompt: "List the files\nhere",
    }));
  });

  it("spawnCopilotSession forwards a custom command template", async () => {
    invoke.mockResolvedValueOnce(7);
    await backend.spawnCopilotSession("t1", "/cwd", null, 30, 120, "copilot --yolo");
    expect(invoke).toHaveBeenCalledWith("spawn_copilot_session", expect.objectContaining({
      command: "copilot --yolo",
    }));
  });

  it("spawnCopilotSession defaults resumeSessionId to null and pid to null", async () => {
    invoke.mockResolvedValueOnce(null);
    const pid = await backend.spawnCopilotSession("t1", "/cwd");
    expect(pid).toBeNull();
    expect(invoke).toHaveBeenCalledWith("spawn_copilot_session", expect.objectContaining({
      resumeSessionId: null,
      rows: 30,
      cols: 120,
    }));
  });

  it("readFile passes path", async () => {
    invoke.mockResolvedValueOnce("content");
    const result = await backend.readFile("/some/path");
    expect(result).toBe("content");
    expect(invoke).toHaveBeenCalledWith("read_file", { path: "/some/path" });
  });

  it("saveScrollback passes data", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.saveScrollback("t1", "scrollback data");
    expect(invoke).toHaveBeenCalledWith("save_scrollback", { tileId: "t1", scrollback: "scrollback data" });
  });

  it("loadScrollback returns invoke result", async () => {
    invoke.mockResolvedValueOnce("data");
    const result = await backend.loadScrollback("t1");
    expect(result).toBe("data");
  });

  it("detectGitInfo unpacks tuple result", async () => {
    invoke.mockResolvedValueOnce(["repo-url", "main"]);
    const result = await backend.detectGitInfo("/path");
    expect(result).toEqual({ repo: "repo-url", branch: "main" });
  });

  it("gitLog passes directory and limit", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.gitLog("/dir", 50);
    expect(invoke).toHaveBeenCalledWith("git_log", { directory: "/dir", limit: 50 });
  });

  it("searchFiles passes query", async () => {
    invoke.mockResolvedValueOnce(["a.ts"]);
    const result = await backend.searchFiles("/", "a");
    expect(result).toEqual(["a.ts"]);
    expect(invoke).toHaveBeenCalledWith("search_files", { directory: "/", query: "a" });
  });

  it("searchInFiles passes directory, query, limit, and options", async () => {
    invoke.mockResolvedValueOnce([{ path: "a.ts", line_number: 1, line_text: "foo" }]);
    const result = await backend.searchInFiles("/", "foo", 25, { caseSensitive: true, regex: false });
    expect(result).toEqual([{ path: "a.ts", line_number: 1, line_text: "foo" }]);
    expect(invoke).toHaveBeenCalledWith("search_in_files", { directory: "/", query: "foo", limit: 25, options: { caseSensitive: true, regex: false } });
  });

  it("getLayout passes workstreamId", async () => {
    invoke.mockResolvedValueOnce({ workstream_id: "w1" });
    await backend.getLayout("w1");
    expect(invoke).toHaveBeenCalledWith("get_layout", { workstreamId: "w1" });
  });

  it("updateLayout passes args", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateLayout("w1", { layout_mode: "vertical" });
    expect(invoke).toHaveBeenCalledWith("update_layout", expect.objectContaining({
      workstreamId: "w1",
      layoutMode: "vertical",
    }));
  });

  it("writeToTerminal, resizeTerminal, closeTerminal call correct commands", async () => {
    invoke.mockResolvedValue(undefined);
    await backend.writeToTerminal("t1", "input");
    expect(invoke).toHaveBeenCalledWith("write_to_pty", { tileId: "t1", data: "input" });
    await backend.resizeTerminal("t1", 24, 80);
    expect(invoke).toHaveBeenCalledWith("resize_pty", { tileId: "t1", rows: 24, cols: 80 });
    await backend.closeTerminal("t1");
    expect(invoke).toHaveBeenCalledWith("close_terminal", { tileId: "t1" });
  });

  it("watchSession passes args", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.watchSession("t1", "session-name");
    expect(invoke).toHaveBeenCalledWith("watch_session", { tileId: "t1", sessionName: "session-name" });
  });

  it("unwatchSession passes tileId", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.unwatchSession("t1");
    expect(invoke).toHaveBeenCalledWith("unwatch_session", { tileId: "t1" });
  });

  it("updateTileConfig passes config", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.updateTileConfig("t1", '{"a":1}', "new title");
    expect(invoke).toHaveBeenCalledWith("update_tile_config", { tileId: "t1", configJson: '{"a":1}', title: "new title" });
  });

  it("deleteTile, deleteWorkstream call correct commands", async () => {
    invoke.mockResolvedValue(undefined);
    await backend.deleteTile("t1");
    expect(invoke).toHaveBeenCalledWith("delete_tile", { tileId: "t1" });
    await backend.deleteWorkstream("w1");
    expect(invoke).toHaveBeenCalledWith("delete_workstream", { id: "w1" });
  });

  it("listDirectory, gitDiffFiles, gitDiffFile, gitShowCommit, gitCurrentBranch call correct commands", async () => {
    invoke.mockResolvedValue([]);
    await backend.listDirectory("/");
    expect(invoke).toHaveBeenCalledWith("list_directory", { path: "/" });
    await backend.gitDiffFiles("/", "unstaged");
    expect(invoke).toHaveBeenCalledWith("git_diff_files", { directory: "/", mode: "unstaged", baseRef: null });
    await backend.gitDiffFile("/", "f.ts", "unstaged");
    expect(invoke).toHaveBeenCalledWith("git_diff_file", { directory: "/", filePath: "f.ts", mode: "unstaged", baseRef: null });
    invoke.mockResolvedValueOnce([["a.ts", "A"], ["b.ts", "M"], ["c.ts", "X"]]);
    const statusFiles = await backend.gitDiffFilesWithStatus("/", "custom_branch", "release/1.0");
    expect(invoke).toHaveBeenCalledWith("git_diff_files_with_status", { directory: "/", mode: "custom_branch", baseRef: "release/1.0" });
    expect(statusFiles).toEqual([
      { path: "a.ts", status: "A" },
      { path: "b.ts", status: "M" },
      { path: "c.ts", status: "M" }, // unknown -> M fallback
    ]);
    invoke.mockResolvedValueOnce(["before-text", "after-text"]);
    const sides = await backend.gitDiffFileSides("/", "f.ts", "custom_branch", "release/1.0");
    expect(invoke).toHaveBeenCalledWith("git_diff_file_sides", { directory: "/", filePath: "f.ts", mode: "custom_branch", baseRef: "release/1.0" });
    expect(sides).toEqual({ before: "before-text", after: "after-text" });
    invoke.mockResolvedValueOnce({ paths: ["b.ts", "a.ts"], freshness: "content_changed" });
    expect(await backend.getDiffOrder("ws-1", "/repo", "custom_branch", "main")).toEqual({
      paths: ["b.ts", "a.ts"],
      freshness: "content_changed",
    });
    expect(invoke).toHaveBeenCalledWith("get_diff_order", {
      workstreamId: "ws-1",
      directory: "/repo",
      mode: "custom_branch",
      baseRef: "main",
    });
    invoke.mockResolvedValueOnce(null);
    expect(await backend.getDiffOrder("ws-1", "/repo", "unstaged")).toBeNull();
    await backend.gitShowCommit("/", "abc");
    expect(invoke).toHaveBeenCalledWith("git_show_commit", { directory: "/", hash: "abc" });
    await backend.gitCurrentBranch("/");
    expect(invoke).toHaveBeenCalledWith("git_current_branch", { directory: "/" });
    invoke.mockResolvedValueOnce(["feature/a", "main"]);
    expect(await backend.gitListBranches("/")).toEqual(["feature/a", "main"]);
    expect(invoke).toHaveBeenCalledWith("git_list_branches", { directory: "/" });
    invoke.mockResolvedValueOnce([2, 3, "abc1234"]);
    const tracking = await backend.gitBranchTrackingInfo("/");
    expect(invoke).toHaveBeenCalledWith("git_branch_tracking_info", { directory: "/" });
    expect(tracking).toEqual({ ahead: 2, behind: 3, remoteHeadShort: "abc1234" });
  });

  it("discoverCopilotConfig passes workstreamDir", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.discoverCopilotConfig("/repo");
    expect(invoke).toHaveBeenCalledWith("discover_copilot_config", { workstreamDir: "/repo" });
  });

  it("session plan/todo/dep commands invoke with sessionId", async () => {
    invoke.mockResolvedValue([]);
    await backend.listSessionPlans("s1");
    expect(invoke).toHaveBeenCalledWith("query_session_plans", { sessionId: "s1" });
    invoke.mockResolvedValueOnce(null);
    await backend.getCurrentSessionPlan("s1");
    expect(invoke).toHaveBeenCalledWith("query_session_current_plan", { sessionId: "s1" });
    await backend.listSessionTodoDeps("s1");
    expect(invoke).toHaveBeenCalledWith("query_session_todo_deps", { sessionId: "s1" });
    await backend.listSessionTodos("s1");
    expect(invoke).toHaveBeenCalledWith("query_session_todos", { sessionId: "s1" });
  });

  it("session file comment commands map to snake_case Tauri commands", async () => {
    invoke.mockResolvedValueOnce([]);
    await backend.listSessionFileComments("ws-1", "src/a.ts");
    expect(invoke).toHaveBeenCalledWith("list_session_file_comments", {
      workstreamId: "ws-1",
      file: "src/a.ts",
    });

    invoke.mockResolvedValueOnce({ id: "fc-1" });
    await backend.addSessionFileComment("ws-1", "src/a.ts", 5, 7, "  foo();", "note");
    expect(invoke).toHaveBeenCalledWith("add_session_file_comment", {
      workstreamId: "ws-1",
      file: "src/a.ts",
      anchorLineStart: 5,
      anchorLineEnd: 7,
      anchorText: "  foo();",
      body: "note",
    });

    invoke.mockResolvedValueOnce({ id: "fc-2" });
    await backend.replySessionFileComment("ws-1", "fc-1", "reply");
    expect(invoke).toHaveBeenCalledWith("reply_session_file_comment", {
      workstreamId: "ws-1",
      parentId: "fc-1",
      body: "reply",
    });

    invoke.mockResolvedValueOnce({ id: "fc-1" });
    await backend.updateSessionFileComment("ws-1", "fc-1", "edited");
    expect(invoke).toHaveBeenCalledWith("update_session_file_comment", {
      workstreamId: "ws-1",
      id: "fc-1",
      body: "edited",
    });

    invoke.mockResolvedValueOnce({ id: "fc-1" });
    await backend.setSessionFileCommentStatus("ws-1", "fc-1", "resolved");
    expect(invoke).toHaveBeenCalledWith("set_session_file_comment_status", {
      workstreamId: "ws-1",
      id: "fc-1",
      status: "resolved",
    });

    invoke.mockResolvedValueOnce(undefined);
    await backend.deleteSessionFileComment("ws-1", "fc-1");
    expect(invoke).toHaveBeenCalledWith("delete_session_file_comment", {
      workstreamId: "ws-1",
      id: "fc-1",
    });
  });

  it("resolves the workstream's bound session", async () => {
    invoke.mockResolvedValueOnce("sess-1");
    expect(await backend.resolveWorkstreamSession("ws-1")).toBe("sess-1");
    expect(invoke).toHaveBeenCalledWith("resolve_workstream_session", { workstreamId: "ws-1" });
  });

  it("thin command wrappers forward their arguments", async () => {
    // These are one-line invoke() passthroughs, but an untested wrapper is
    // exactly where a renamed command or a mistyped argument key hides.
    const cases: Array<[() => Promise<unknown>, string, unknown]> = [
      [() => backend.createDirectory("/d"), "create_directory", { path: "/d" }],
      [() => backend.cancelSearches(), "cancel_searches", undefined],
      [() => backend.completeSessionPlan("s1", "p1"), "complete_session_plan", { sessionId: "s1", planId: "p1" }],
      [() => backend.watchSessionFeatures("s1"), "watch_session_features", { sessionId: "s1" }],
      [() => backend.unwatchSessionFeatures("s1"), "unwatch_session_features", { sessionId: "s1" }],
      [() => backend.listSessionFeatures("s1"), "list_session_features", { sessionId: "s1" }],
    ];
    for (const [call, command, args] of cases) {
      invoke.mockReset();
      invoke.mockResolvedValueOnce(undefined);
      await call();
      if (args === undefined) expect(invoke).toHaveBeenCalledWith(command);
      else expect(invoke).toHaveBeenCalledWith(command, args);
    }
  });
}); 

/**
 * The loaded set is how the user tracks in-progress work, so it has to survive
 * a restart. It rides on the workstream row rather than a settings blob: a
 * deleted workstream takes its flag with it, so the restored set can never
 * name a workstream that no longer exists.
 */
describe("TauriBackend loaded workstreams", () => {
  let backend: TauriBackend;

  beforeEach(() => {
    invoke.mockReset();
    backend = new TauriBackend();
  });

  it("persists a workstream being opened", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.setWorkstreamLoaded("ws-1", true);
    expect(invoke).toHaveBeenCalledWith("set_workstream_loaded", {
      id: "ws-1",
      loaded: true,
    });
  });

  it("persists a workstream being closed", async () => {
    invoke.mockResolvedValueOnce(undefined);
    await backend.setWorkstreamLoaded("ws-1", false);
    expect(invoke).toHaveBeenCalledWith("set_workstream_loaded", {
      id: "ws-1",
      loaded: false,
    });
  });

  it("pairBoards (ADR 062): the native board store, made once", async () => {
    invoke.mockResolvedValue([]);
    expect(backend.pairBoards()).toBe(backend.pairBoards());
    expect(await backend.pairBoards().listBoards("/w")).toEqual([]);
    expect(invoke).toHaveBeenCalledWith("pair_boards_list", { root: "/w" });
  });
});
