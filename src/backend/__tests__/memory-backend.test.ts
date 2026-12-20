import { describe, it, expect, beforeEach } from "vitest";
import { MemoryBackend } from "../memory-backend";
import { rewriteTileCwd } from "../../domain/worktree-change";

describe("MemoryBackend work lanes", () => {
  /**
   * Sizing ids off the map let a deleted lane's id be reused, which silently
   * moved another lane's members into the new one.
   */
  it("never reuses a lane id after a deletion", async () => {
    const backend = new MemoryBackend();
    const a = await backend.createWorkLane("A");
    const b = await backend.createWorkLane("B");
    await backend.deleteWorkLane(a.id);
    const c = await backend.createWorkLane("C");

    expect(c.id).not.toBe(b.id);
    const lanes = await backend.listWorkLanes();
    expect(lanes.map((l) => l.name).sort()).toEqual(["B", "C"]);
  });

  it("reuses a lane when the name matches, ignoring case and padding", async () => {
    const backend = new MemoryBackend();
    const first = await backend.createWorkLane("Media Store");
    const again = await backend.createWorkLane("  media store  ");
    expect(again.id).toBe(first.id);
    expect(await backend.listWorkLanes()).toHaveLength(1);
  });

  /** Matches the Rust guard: the clearing sentinel cannot also be a lane. */
  it("refuses to create a lane called none", async () => {
    const backend = new MemoryBackend();
    await expect(backend.createWorkLane("None")).rejects.toThrow(/reserved/);
  });

  /** Rename must enforce everything creation does. */
  it("refuses a rename that duplicates or reserves a name", async () => {
    const backend = new MemoryBackend();
    await backend.createWorkLane("Équipe");
    const other = await backend.createWorkLane("Other");

    await expect(backend.renameWorkLane(other.id, "équipe")).rejects.toThrow(/already exists/);
    await expect(backend.renameWorkLane(other.id, " NONE ")).rejects.toThrow(/reserved/);

    // Its own name in different casing is not a collision with itself.
    await backend.renameWorkLane(other.id, "OTHER");
    const lanes = await backend.listWorkLanes();
    expect(lanes.find((l) => l.id === other.id)?.name).toBe("OTHER");
  });

  it("re-files members as No lane when their lane is deleted", async () => {
    const backend = new MemoryBackend();
    const ws = await backend.createWorkstream("One", "/w");
    const lane = await backend.createWorkLane("Media Store");
    await backend.assignWorkstreamLane(ws.id, lane.id);

    await backend.deleteWorkLane(lane.id);
    const [after] = await backend.listWorkstreams();
    expect(after.lane_id).toBeNull();
  });
});

describe("MemoryBackend", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    backend = new MemoryBackend();
  });

  describe("workstreams", () => {
    it("starts empty", async () => {
      const ws = await backend.listWorkstreams();
      expect(ws).toEqual([]);
    });

    it("creates and lists a workstream", async () => {
      const ws = await backend.createWorkstream("My Project", "C:\\project");
      expect(ws.name).toBe("My Project");
      expect(ws.directory).toBe("C:\\project");
      expect(ws.status).toBe("active");
      expect(ws.id).toBeTruthy();

      const list = await backend.listWorkstreams();
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe(ws.id);
    });

    it("updates a workstream", async () => {
      const ws = await backend.createWorkstream("Old Name", "C:\\");
      await backend.updateWorkstream(ws.id, { name: "New Name" });

      const list = await backend.listWorkstreams();
      expect(list[0].name).toBe("New Name");
    });

    it("throws when updating non-existent workstream", async () => {
      await expect(
        backend.updateWorkstream("nonexistent", { name: "x" })
      ).rejects.toThrow("Workstream not found");
    });

    it("deletes a workstream", async () => {
      const ws = await backend.createWorkstream("To Delete", "C:\\");
      await backend.deleteWorkstream(ws.id);

      const list = await backend.listWorkstreams();
      expect(list).toHaveLength(0);
    });

    it("deletes associated tiles when workstream is deleted", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\");
      await backend.createTile(ws.id, "terminal", "T1", "{}");
      await backend.deleteWorkstream(ws.id);

      const tiles = await backend.listTiles(ws.id);
      expect(tiles).toHaveLength(0);
    });

    it("switches to an existing worktree and leaves the current worktree branch intact", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\Repos\\app", { worktreeBranch: "feature/current" });

      const result = await backend.changeWorkstreamWorktree(ws.id, "switch_existing", { directory: "D:\\Worktrees\\app-fix" });

      expect(result.workstream.directory).toBe("D:\\Worktrees\\app-fix");
      expect(result.workstream.worktree_branch).toBe("feature/current");
      const [stored] = await backend.listWorkstreams();
      expect(stored.directory).toBe("D:\\Worktrees\\app-fix");
      expect(stored.worktree_branch).toBe("feature/current");
    });

    it("switches worktrees by rewriting restartable tile cwd values and leaving file explorer tiles untouched", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\Repos\\app", { worktreeBranch: "feature/current" });
      const terminalConfig = JSON.stringify({ cwd: "C:\\Repos\\app", command: "pwsh" });
      const copilotConfig = JSON.stringify({ cwd: "C:\\Repos\\app", resumeSessionId: "abc" });
      const explorerConfig = JSON.stringify({ cwd: "C:\\Repos\\app", selectedPath: "README.md" });
      const terminal = await backend.createTile(ws.id, "terminal", "Terminal", terminalConfig);
      const copilot = await backend.createTile(ws.id, "copilot_session", "Copilot", copilotConfig);
      const explorer = await backend.createTile(ws.id, "file_explorer", "Files", explorerConfig);

      await backend.changeWorkstreamWorktree(ws.id, "switch_existing", { directory: "D:\\Worktrees\\app-fix" });

      const tiles = await backend.listTiles(ws.id);
      expect(tiles.find((tile) => tile.id === terminal.id)?.config_json).toBe(
        rewriteTileCwd(terminalConfig, "D:\\Worktrees\\app-fix", "terminal")
      );
      expect(tiles.find((tile) => tile.id === copilot.id)?.config_json).toBe(
        rewriteTileCwd(copilotConfig, "D:\\Worktrees\\app-fix", "copilot_session")
      );
      expect(tiles.find((tile) => tile.id === explorer.id)?.config_json).toBe(explorerConfig);
    });

    it("returns affected tile ids only for restartable tiles when switching worktrees", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\Repos\\app");
      const terminal = await backend.createTile(ws.id, "terminal", "Terminal", "{}");
      const copilot = await backend.createTile(ws.id, "copilot_session", "Copilot", "{}");
      await backend.createTile(ws.id, "file_explorer", "Files", "{}");

      const result = await backend.changeWorkstreamWorktree(ws.id, "switch_existing", { directory: "D:\\Worktrees\\app-fix" });

      expect(result.affectedTileIds).toEqual([terminal.id, copilot.id]);
    });

    it("creates a new worktree by setting the branch and deriving a sibling directory", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\Repos\\app", { worktreeBranch: "main" });

      const result = await backend.changeWorkstreamWorktree(ws.id, "create_new", { branchName: "feature/login" });

      expect(result.workstream.directory).toBe("C:\\Repos\\login");
      expect(result.workstream.worktree_branch).toBe("feature/login");
    });

    it("throws when changing an unknown workstream", async () => {
      await expect(
        backend.changeWorkstreamWorktree("missing", "switch_existing", { directory: "D:\\Worktrees\\app-fix" })
      ).rejects.toThrow("Workstream not found: missing");
    });

    it("throws when switching to an existing worktree without a directory", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\Repos\\app");

      await expect(backend.changeWorkstreamWorktree(ws.id, "switch_existing", {})).rejects.toThrow("Directory is required");
    });

    it("throws when creating a new worktree without a branch name", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\Repos\\app");

      await expect(backend.changeWorkstreamWorktree(ws.id, "create_new", {})).rejects.toThrow("Branch name is required");
    });
  });

  describe("tiles", () => {
    let wsId: string;

    beforeEach(async () => {
      const ws = await backend.createWorkstream("Test WS", "C:\\");
      wsId = ws.id;
    });

    it("creates and lists tiles", async () => {
      const tile = await backend.createTile(wsId, "terminal", "My Terminal", '{"cwd":"C:\\\\"}');
      expect(tile.tile_type).toBe("terminal");
      expect(tile.title).toBe("My Terminal");

      const tiles = await backend.listTiles(wsId);
      expect(tiles).toHaveLength(1);
      expect(tiles[0].id).toBe(tile.id);
    });

    it("only lists tiles for the given workstream", async () => {
      const ws2 = await backend.createWorkstream("Other WS", "D:\\");
      await backend.createTile(wsId, "terminal", "T1", "{}");
      await backend.createTile(ws2.id, "code_viewer", "C1", "{}");

      const tiles1 = await backend.listTiles(wsId);
      expect(tiles1).toHaveLength(1);
      expect(tiles1[0].tile_type).toBe("terminal");

      const tiles2 = await backend.listTiles(ws2.id);
      expect(tiles2).toHaveLength(1);
      expect(tiles2[0].tile_type).toBe("code_viewer");
    });

    it("deletes a tile", async () => {
      const tile = await backend.createTile(wsId, "terminal", "T1", "{}");
      await backend.deleteTile(tile.id);

      const tiles = await backend.listTiles(wsId);
      expect(tiles).toHaveLength(0);
    });
  });

  describe("layout", () => {
    it("returns default layout for new workstream", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\");
      const layout = await backend.getLayout(ws.id);
      expect(layout.workstream_id).toBe(ws.id);
      expect(layout.tile_order_json).toBe("[]");
      expect(layout.fullscreen_tile_id).toBeNull();
    });

    it("updates layout", async () => {
      const ws = await backend.createWorkstream("WS", "C:\\");
      await backend.updateLayout(ws.id, {
        tile_order_json: '["a","b"]',
        fullscreen_tile_id: "a",
      });

      const layout = await backend.getLayout(ws.id);
      expect(layout.tile_order_json).toBe('["a","b"]');
      expect(layout.fullscreen_tile_id).toBe("a");
    });

    it("returns default layout for unknown workstream", async () => {
      const layout = await backend.getLayout("unknown");
      expect(layout.tile_order_json).toBe("[]");
    });
  });

  describe("files", () => {
    it("reads seeded files", async () => {
      backend.seedFile("/test.txt", "hello world");
      const content = await backend.readFile("/test.txt");
      expect(content).toBe("hello world");
    });

    it("throws for non-existent files", async () => {
      await expect(backend.readFile("/nope")).rejects.toThrow("File not found");
    });
  });

  describe("scrollback", () => {
    it("saves and loads scrollback", async () => {
      await backend.saveScrollback("tile-1", "scrollback data");
      const data = await backend.loadScrollback("tile-1");
      expect(data).toBe("scrollback data");
    });

    it("returns null for no scrollback", async () => {
      const data = await backend.loadScrollback("tile-unknown");
      expect(data).toBeNull();
    });
  });

  describe("terminal lifecycle", () => {
    it("spawns and closes terminals", async () => {
      await backend.spawnTerminal("t1", "C:\\");
      // Writing should work after spawn
      await expect(backend.writeToTerminal("t1", "ls")).resolves.toBeUndefined();
      await backend.closeTerminal("t1");
      // Writing should fail after close
      await expect(backend.writeToTerminal("t1", "ls")).rejects.toThrow("No terminal");
    });

    it("resizing non-existent terminal throws", async () => {
      await expect(backend.resizeTerminal("nope", 30, 120)).rejects.toThrow("No terminal");
    });

    it("spawnCopilotSession records the call and registers the terminal", async () => {
      // Clear the cross-test invoke log.
      (window as unknown as { __WS_INVOKE_LOG__?: unknown[] }).__WS_INVOKE_LOG__ = [];
      const pid = await backend.spawnCopilotSession("t-copilot", "C:\\repo", "abc-123", 30, 120);
      expect(pid).toBeNull();
      // Writing afterwards must work — terminal was registered.
      await expect(backend.writeToTerminal("t-copilot", "x")).resolves.toBeUndefined();
      const log = (window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> }).__WS_INVOKE_LOG__ ?? [];
      const entry = log.find((e) => e.cmd === "spawn_copilot_session");
      expect(entry).toBeTruthy();
      expect(entry!.args.resumeSessionId).toBe("abc-123");
      expect(entry!.args.tileId).toBe("t-copilot");
    });

    it("spawnCopilotSession defaults resumeSessionId to null", async () => {
      (window as unknown as { __WS_INVOKE_LOG__?: unknown[] }).__WS_INVOKE_LOG__ = [];
      await backend.spawnCopilotSession("t-fresh", "C:\\repo");
      const log = (window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> }).__WS_INVOKE_LOG__ ?? [];
      const entry = log.find((e) => e.cmd === "spawn_copilot_session");
      expect(entry!.args.resumeSessionId).toBeNull();
    });

    it("spawnTerminal also records to the invoke log when a window is present", async () => {
      (window as unknown as { __WS_INVOKE_LOG__?: unknown[] }).__WS_INVOKE_LOG__ = [];
      await backend.spawnTerminal("t-term", "C:\\", "pwsh.exe", ["-NoLogo"]);
      const log = (window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> }).__WS_INVOKE_LOG__ ?? [];
      const entry = log.find((e) => e.cmd === "spawn_terminal");
      expect(entry!.args.command).toBe("pwsh.exe");
    });
  });

  describe("git info", () => {
    it("returns null repo and branch by default", async () => {
      const info = await backend.detectGitInfo("C:\\anything");
      expect(info.repo).toBeNull();
      expect(info.branch).toBeNull();
    });
  });

  describe("searchFiles", () => {
    it("returns matching files by name", async () => {
      backend.seedFile("/project/src/main.ts", "");
      backend.seedFile("/project/src/utils.ts", "");
      backend.seedFile("/project/readme.md", "");

      const results = await backend.searchFiles("/project", "main");
      expect(results).toEqual(["/project/src/main.ts"]);
    });

    it("is case-insensitive", async () => {
      backend.seedFile("/project/App.tsx", "");
      const results = await backend.searchFiles("/project", "app");
      expect(results).toEqual(["/project/App.tsx"]);
    });

    it("returns empty for no matches", async () => {
      backend.seedFile("/project/index.ts", "");
      const results = await backend.searchFiles("/project", "zzz");
      expect(results).toEqual([]);
    });
  });

  describe("searchInFiles", () => {
    it("finds matches across files with line numbers (case-insensitive)", async () => {
      backend.seedFile("/p/a.ts", "Hello World\nanother line\n");
      backend.seedFile("/p/b.ts", "nothing here\nwOrLd peace\n");
      const results = await backend.searchInFiles("/p", "world");
      const sorted = [...results].sort((x, y) => x.path.localeCompare(y.path));
      expect(sorted).toEqual([
        { path: "/p/a.ts", line_number: 1, line_text: "Hello World" },
        { path: "/p/b.ts", line_number: 2, line_text: "wOrLd peace" },
      ]);
    });

    it("returns empty for blank query", async () => {
      backend.seedFile("/p/a.ts", "anything");
      const results = await backend.searchInFiles("/p", "   ");
      expect(results).toEqual([]);
    });

    it("respects the limit argument", async () => {
      for (let i = 0; i < 10; i++) {
        backend.seedFile(`/p/f${i}.ts`, "needle\n");
      }
      const results = await backend.searchInFiles("/p", "needle", 3);
      expect(results.length).toBe(3);
    });

    it("matches case-sensitively when the option is set", async () => {
      backend.seedFile("/p/a.ts", "Needle\nneedle\nNEEDLE");
      const ci = await backend.searchInFiles("/p", "needle");
      expect(ci.length).toBe(3);
      const cs = await backend.searchInFiles("/p", "needle", undefined, { caseSensitive: true });
      expect(cs.map((m) => m.line_number)).toEqual([2]);
    });

    it("treats the query as a regex when the option is set", async () => {
      backend.seedFile("/p/a.ts", "foo123\nfooXYZ\nbar123");
      const res = await backend.searchInFiles("/p", "foo\\d+", undefined, { regex: true });
      expect(res.map((m) => m.line_number)).toEqual([1]);
      // Same query as a literal substring → no match.
      const lit = await backend.searchInFiles("/p", "foo\\d+");
      expect(lit).toEqual([]);
    });

    it("returns empty for an invalid regex", async () => {
      backend.seedFile("/p/a.ts", "anything");
      const res = await backend.searchInFiles("/p", "(unclosed", undefined, { regex: true });
      expect(res).toEqual([]);
    });
  });

  describe("gitDiff", () => {
    it("gitDiffFiles returns empty array", async () => {
      const files = await backend.gitDiffFiles("C:\\project", "unstaged");
      expect(files).toEqual([]);
    });

    it("gitDiffFile returns empty string", async () => {
      const diff = await backend.gitDiffFile("C:\\project", "file.ts", "unstaged");
      expect(diff).toBe("");
    });

    it("gitDiffFilesWithStatus returns empty array", async () => {
      const files = await backend.gitDiffFilesWithStatus("C:\\project", "unstaged");
      expect(files).toEqual([]);
    });

    it("gitDiffFileSides returns empty sides", async () => {
      const sides = await backend.gitDiffFileSides("C:\\project", "file.ts", "unstaged");
      expect(sides).toEqual({ before: "", after: "" });
    });

    it("gitBranchTrackingInfo returns zeroed defaults", async () => {
      const t = await backend.gitBranchTrackingInfo("C:\\project");
      expect(t).toEqual({ ahead: 0, behind: 0, remoteHeadShort: "" });
    });

    it("gitListBranches returns offline branch fixtures", async () => {
      expect(await backend.gitListBranches("C:\\project")).toEqual(["main"]);
    });
  });

  describe("discoverCopilotConfig", () => {
    it("returns empty array by default", async () => {
      const items = await backend.discoverCopilotConfig();
      expect(items).toEqual([]);
    });

    it("returns empty array with workstream dir", async () => {
      const items = await backend.discoverCopilotConfig("C:\\project");
      expect(items).toEqual([]);
    });
  });

  describe("session plan/todo introspection", () => {
    it("returns empty defaults", async () => {
      expect(await backend.listSessionPlans("s")).toEqual([]);
      expect(await backend.getCurrentSessionPlan("s")).toBeNull();
      expect(await backend.listSessionTodoDeps("s")).toEqual([]);
      expect(await backend.listSessionTodos("s")).toEqual([]);
    });
  });


  describe("terminals", () => {
    it("spawns and tracks a terminal", async () => {
      await backend.spawnTerminal("tile-1", "/", "bash");
      await backend.writeToTerminal("tile-1", "echo hi");
      await backend.resizeTerminal("tile-1", 24, 80);
      await backend.closeTerminal("tile-1");
      // After close, writing should throw
      await expect(backend.writeToTerminal("tile-1", "x")).rejects.toThrow();
    });

    it("throws when writing to non-existent terminal", async () => {
      await expect(backend.writeToTerminal("ghost", "x")).rejects.toThrow();
      await expect(backend.resizeTerminal("ghost", 1, 1)).rejects.toThrow();
    });
  });

  describe("scrollback + sessions", () => {
    it("saves and loads scrollback", async () => {
      await backend.saveScrollback("t1", "hello");
      expect(await backend.loadScrollback("t1")).toBe("hello");
    });

    it("returns null for unknown scrollback", async () => {
      expect(await backend.loadScrollback("none")).toBeNull();
    });

    it("watchSession/unwatchSession are no-ops", async () => {
      await expect(backend.watchSession("t1", "name")).resolves.toBeUndefined();
      await expect(backend.unwatchSession("t1")).resolves.toBeUndefined();
    });
  });

  describe("readFile + detectGitInfo", () => {
    it("reads seeded file", async () => {
      backend.seedFile("/a.txt", "hello");
      expect(await backend.readFile("/a.txt")).toBe("hello");
    });

    it("throws on missing file", async () => {
      await expect(backend.readFile("/missing")).rejects.toThrow();
    });

    it("detectGitInfo returns nulls", async () => {
      expect(await backend.detectGitInfo("/")).toEqual({ repo: null, branch: null });
    });

    it("listDirectory returns seeded files", async () => {
      backend.seedFile("/x/a.ts", "");
      backend.seedFile("/x/b.ts", "");
      const list = await backend.listDirectory("/x");
      expect(list.length).toBe(2);
    });

    it("listDirectory reports file size", async () => {
      backend.seedFile("/y/small.txt", "hi");
      backend.seedFile("/y/big.txt", "x".repeat(2048));
      const list = await backend.listDirectory("/y");
      const small = list.find((e) => e.name === "small.txt");
      const big = list.find((e) => e.name === "big.txt");
      expect(small?.size).toBe(2);
      expect(big?.size).toBe(2048);
      expect(small?.is_dir).toBe(false);
    });

    it("createFile adds a new empty file and rejects duplicates", async () => {
      await backend.createFile("/new/file.txt");
      expect(await backend.readFile("/new/file.txt")).toBe("");
      await expect(backend.createFile("/new/file.txt")).rejects.toThrow("already exists");
    });

    it("createDirectory creates a dir and rejects duplicates", async () => {
      await backend.createDirectory("/new/folder");
      await expect(backend.createDirectory("/new/folder")).rejects.toThrow("already exists");
    });
  });

  describe("layout + git stubs", () => {
    it("getLayout returns default for unknown workstream", async () => {
      const layout = await backend.getLayout("unknown");
      expect(layout.workstream_id).toBe("unknown");
      expect(layout.layout_mode).toBe("auto");
      expect(layout.tile_order_json).toBe("[]");
    });

    it("updateLayout creates and updates", async () => {
      await backend.updateLayout("ws1", { layout_mode: "vertical" });
      const layout = await backend.getLayout("ws1");
      expect(layout.layout_mode).toBe("vertical");
    });

    it("gitLog returns stub commits", async () => {
      const log = await backend.gitLog("/");
      expect(log.length).toBeGreaterThan(0);
      expect(log[0].hash).toBeTruthy();
    });

    it("gitShowCommit returns stub diff", async () => {
      const diff = await backend.gitShowCommit("/", "abc");
      expect(diff).toContain("commit");
    });

    it("gitCurrentBranch returns 'main'", async () => {
      expect(await backend.gitCurrentBranch("/")).toBe("main");
    });

    it("updateTileConfig updates config and title", async () => {
      const ws = await backend.createWorkstream("ws", "/");
      const tile = await backend.createTile(ws.id, "terminal", "t1", "{}");
      await backend.updateTileConfig(tile.id, '{"x":1}', "renamed");
      const tiles = await backend.listTiles(ws.id);
      expect(tiles[0].config_json).toBe('{"x":1}');
      expect(tiles[0].title).toBe("renamed");
    });

    it("updateTileConfig handles missing tile gracefully", async () => {
      await expect(backend.updateTileConfig("missing", "{}")).resolves.toBeUndefined();
    });
  });
});

describe("MemoryBackend switching repo via change-worktree", () => {
  let backend: MemoryBackend;
  beforeEach(() => {
    backend = new MemoryBackend();
  });

  it("moves the workstream to the project that owns the chosen directory", async () => {
    // Switching worktree and switching repo are the same gesture; leaving
    // project_id behind would render the wrong repo colour and group the
    // workstream under a repo it no longer lives in.
    const waimea = await backend.createProject("waimea", "/Code/waimea");
    const sdk = await backend.createProject("sdk", "/Code/sdk");
    const ws = await backend.createWorkstream("WS", "/Code/waimea", { projectId: waimea.id });

    const result = await backend.changeWorkstreamWorktree(ws.id, "switch_existing", {
      directory: "/Code/sdk",
    });

    expect(result.workstream.project_id).toBe(sdk.id);
    expect((await backend.listWorkstreams())[0].project_id).toBe(sdk.id);
  });

  it("keeps the project when switching within the same repo", async () => {
    const waimea = await backend.createProject("waimea", "/Code/waimea");
    const ws = await backend.createWorkstream("WS", "/Code/waimea", { projectId: waimea.id });

    const result = await backend.changeWorkstreamWorktree(ws.id, "switch_existing", {
      directory: "/Code/waimea",
    });

    expect(result.workstream.project_id).toBe(waimea.id);
  });

  it("refuses a directory that belongs to no known repo", async () => {
    // Refusing is the decision: importing silently would turn a mistyped path
    // into a stray project.
    const waimea = await backend.createProject("waimea", "/Code/waimea");
    const ws = await backend.createWorkstream("WS", "/Code/waimea", { projectId: waimea.id });

    await expect(
      backend.changeWorkstreamWorktree(ws.id, "switch_existing", { directory: "/Code/unknown" }),
    ).rejects.toThrow(/not part of any repo/i);
  });

  it("leaves the workstream untouched when it refuses", async () => {
    const waimea = await backend.createProject("waimea", "/Code/waimea");
    const ws = await backend.createWorkstream("WS", "/Code/waimea", { projectId: waimea.id });

    await expect(
      backend.changeWorkstreamWorktree(ws.id, "switch_existing", { directory: "/Code/unknown" }),
    ).rejects.toThrow();

    const [stored] = await backend.listWorkstreams();
    expect(stored.directory).toBe("/Code/waimea");
    expect(stored.project_id).toBe(waimea.id);
  });

  it("matches a directory nested inside a repo, not just the repo root", async () => {
    // A worktree lives beside or below its repo; only matching the exact root
    // would refuse every real worktree.
    const sdk = await backend.createProject("sdk", "/Code/sdk");
    await backend.createProject("waimea", "/Code/waimea");
    const ws = await backend.createWorkstream("WS", "/Code/waimea");

    const result = await backend.changeWorkstreamWorktree(ws.id, "switch_existing", {
      directory: "/Code/sdk/worktrees/feature-x",
    });

    expect(result.workstream.project_id).toBe(sdk.id);
  });

  it("keeps create_new on the workstream's own repo", async () => {
    const waimea = await backend.createProject("waimea", "/Code/waimea");
    const ws = await backend.createWorkstream("WS", "/Code/waimea", { projectId: waimea.id });

    const result = await backend.changeWorkstreamWorktree(ws.id, "create_new", {
      branchName: "feature/x",
    });

    expect(result.workstream.project_id).toBe(waimea.id);
  });
});

describe("MemoryBackend repo switch for project-less workstreams", () => {
  let backend: MemoryBackend;
  beforeEach(() => {
    backend = new MemoryBackend();
  });

  it("still lets a workstream with no repo switch anywhere", async () => {
    // A workstream can be created without picking a repo. It never had a
    // binding to lose, so refusing here would be a regression unrelated to
    // changing repo.
    const ws = await backend.createWorkstream("WS", "C:/Repos/app");

    const result = await backend.changeWorkstreamWorktree(ws.id, "switch_existing", {
      directory: "D:/Worktrees/app-fix",
    });

    expect(result.workstream.directory).toBe("D:/Worktrees/app-fix");
    expect(result.workstream.project_id).toBeNull();
  });

  it("adopts a repo when a project-less workstream switches into one", async () => {
    const sdk = await backend.createProject("sdk", "/Code/sdk");
    const ws = await backend.createWorkstream("WS", "/somewhere/else");

    const result = await backend.changeWorkstreamWorktree(ws.id, "switch_existing", {
      directory: "/Code/sdk",
    });

    expect(result.workstream.project_id).toBe(sdk.id);
  });
});

describe("MemoryBackend loaded workstreams", () => {
  it("defaults to not loaded, and round-trips the flag", async () => {
    const backend = new MemoryBackend();
    const ws = await backend.createWorkstream("w1", "/tmp/w1");

    const before = (await backend.listWorkstreams()).find((w) => w.id === ws.id);
    expect(before?.is_loaded ?? false).toBe(false);

    await backend.setWorkstreamLoaded(ws.id, true);
    const after = (await backend.listWorkstreams()).find((w) => w.id === ws.id);
    expect(after?.is_loaded).toBe(true);

    await backend.setWorkstreamLoaded(ws.id, false);
    const closed = (await backend.listWorkstreams()).find((w) => w.id === ws.id);
    expect(closed?.is_loaded).toBe(false);
  });

  /**
   * Opening a window is not an edit to the workstream. If it bumped
   * `updated_at` every open would reorder any recently-touched view.
   */
  it("does not count as touching the workstream", async () => {
    const backend = new MemoryBackend();
    const ws = await backend.createWorkstream("w1", "/tmp/w1");
    const before = (await backend.listWorkstreams()).find((w) => w.id === ws.id)!.updated_at;
    await backend.setWorkstreamLoaded(ws.id, true);
    const after = (await backend.listWorkstreams()).find((w) => w.id === ws.id)!.updated_at;
    expect(after).toBe(before);
  });

  it("keeps the layout in step with tiles, as the Rust backend does", async () => {
    const backend = new MemoryBackend();
    const ws = await backend.createWorkstream("W", "/w");
    const a = await backend.createTile(ws.id, "terminal", "A", "{}");
    const b = await backend.createTile(ws.id, "terminal", "B", "{}");
    expect(JSON.parse((await backend.getLayout(ws.id)).tile_order_json)).toEqual([a.id, b.id]);
    await backend.deleteTile(a.id);
    expect(JSON.parse((await backend.getLayout(ws.id)).tile_order_json)).toEqual([b.id]);
  });

  it("Pair Pilot's boards (ADR 062): one store per backend, and an export lands in its files", async () => {
    const backend = new MemoryBackend();
    expect(backend.pairBoards()).toBe(backend.pairBoards());
    await backend.pairBoards().writeBinaryFile("/w", "/w/design/a.png", btoa("\x89PNG"));
    expect(await backend.readFile("/w/design/a.png")).toBe("\x89PNG");
  });
});
