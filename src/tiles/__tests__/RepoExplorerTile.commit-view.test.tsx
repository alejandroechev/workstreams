import "@testing-library/jest-dom/vitest";
import { render, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

import { BackendProvider } from "../../backend/context";
import type { Backend } from "../../backend/types";
import RepoExplorerTile from "../RepoExplorerTile";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn().mockResolvedValue(null) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@monaco-editor/react", () => ({
  default: () => <div data-testid="monaco-editor" />,
  DiffEditor: () => <div data-testid="diff-editor" />,
}));
vi.mock("../AudioPlayer", () => ({
  default: ({ path }: { path: string }) => <div data-testid="audio-player" data-path={path} />,
}));
vi.mock("../../files/FileEditorView", () => ({
  FileEditorView: (props: ComponentProps<typeof import("../../files/FileEditorView").FileEditorView>) => (
    <div data-testid="file-editor-view" data-path={props.path} />
  ),
}));

function createBackend(): Backend {
  const entries = [{ name: "app.ts", is_dir: false, modified_epoch: 1, size: 12 }];
  return {
    listDirectory: vi.fn().mockResolvedValue(entries),
    readFile: vi.fn().mockResolvedValue("content"),
    gitCurrentBranch: vi.fn().mockResolvedValue("master"),
    searchFiles: vi.fn().mockResolvedValue([]),
    searchInFiles: vi.fn().mockResolvedValue([]),
    cancelSearches: vi.fn().mockResolvedValue(undefined),
    gitDiffFiles: vi.fn().mockResolvedValue([]),
    gitDiffFile: vi.fn().mockResolvedValue(""),
    gitLog: vi.fn().mockResolvedValue([]),
    gitBranchTrackingInfo: vi.fn().mockResolvedValue({ ahead: 0, behind: 0, remoteHeadShort: "" }),
    gitShowCommit: vi.fn().mockResolvedValue("commit abc123\n\n    feat: queue payload\n"),
    listProjects: vi.fn(),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    listWorkstreams: vi.fn(),
    createWorkstream: vi.fn(),
    updateWorkstream: vi.fn(),
    deleteWorkstream: vi.fn(),
    listTiles: vi.fn(),
    createTile: vi.fn(),
    deleteTile: vi.fn(),
    updateTileConfig: vi.fn(),
    getLayout: vi.fn(),
    updateLayout: vi.fn(),
    detectGitInfo: vi.fn(),
    spawnTerminal: vi.fn(),
    spawnCopilotSession: vi.fn(),
    writeToTerminal: vi.fn(),
    resizeTerminal: vi.fn(),
    closeTerminal: vi.fn(),
    saveScrollback: vi.fn(),
    loadScrollback: vi.fn(),
    watchSession: vi.fn(),
    unwatchSession: vi.fn(),
    discoverCopilotConfig: vi.fn(),
    listSessionPlans: vi.fn(),
    getCurrentSessionPlan: vi.fn(),
    listSessionTodoDeps: vi.fn(),
    listSessionTodos: vi.fn(),
  } as unknown as Backend;
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(null);
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => {});
});
afterEach(cleanup);

describe("RepoExplorerTile commit view", () => {
  it("opens on a commit's diff when its view state names one (the Plan graph's diff link)", async () => {
    const backend = createBackend();
    render(
      <BackendProvider backend={backend}>
        <RepoExplorerTile
          tileId="tile-1"
          isFocused
          rootDir="/repo"
          configJson={JSON.stringify({ viewState: { activeTab: "log", commitHash: "abc123" } })}
        />
      </BackendProvider>,
    );
    await waitFor(() => expect(backend.gitShowCommit).toHaveBeenCalledWith("/repo", "abc123"));
  });
});
