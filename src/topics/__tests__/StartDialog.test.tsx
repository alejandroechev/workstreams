import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StartDialog } from "../StartDialog";
import type { StartOptions, StartPreview } from "../../domain/start-workstream";
import { DEFAULT_REVIEWERS } from "../../domain/pair-pilot/review/start";
import type { Topic } from "../../domain/topics";
import type { Project } from "../../domain/types";
import { BUILTIN_TEMPLATES, type TemplateEntry } from "../../domain/pipelines";

afterEach(cleanup);

const topic = (id: string, name: string, over: Partial<Topic> = {}): Topic => ({ id, name, status: "active", default_project_id: null, tag_ids: [], project_ids: [], links: [], log_count: 0, ...over });
const repo = (id: string, name: string) => ({ id, name, directory: `/${name}`, archived: false }) as unknown as Project;
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

/** Start works once it has shown where the workstream will run. */
const submit = async () => {
  await waitFor(() => expect(screen.getByTestId("start-submit")).toBeEnabled());
  fireEvent.click(screen.getByTestId("start-submit"));
};

describe("StartDialog", () => {
  const open = (over: { parent?: boolean; preview?: StartPreview; onStart?: (o: StartOptions) => Promise<void>; templates?: () => Promise<TemplateEntry[]> } = {}) => {
    const preview = vi.fn(async () => over.preview ?? { place: "worktree" as const, projectId: "p1", topicId: "t1", leftBehind: 3 });
    const onStart = vi.fn(over.onStart ?? (async () => {}));
    render(
      <StartDialog parent={over.parent === false ? undefined : { workstreamId: "w", tileId: "s", name: "Parent" }} topicId="t1" topics={[topic("t1", "App"), topic("t2", "Kaksin"), topic("t3", "Gone", { status: "archived" })]}
        projects={[repo("p1", "app"), repo("p2", "kaksin")]} preview={preview} onStart={onStart} onCancel={vi.fn()} templates={over.templates} />,
    );
    return { preview, onStart };
  };

  it("starts with a brief by default, in the parent's topic, and says what stays behind", async () => {
    const { onStart } = open();
    expect(screen.getByTestId("start-mode-brief")).toBeChecked();
    expect(screen.getByTestId("start-submit")).toBeDisabled();
    expect(await screen.findByTestId("start-left-behind")).toHaveTextContent("3 files with uncommitted changes will stay");
    expect(screen.getByTestId("start-place")).toHaveValue("worktree");
    type("start-goal", " Rename it ");
    await submit();
    await waitFor(() => expect(onStart).toHaveBeenCalledWith({ goal: "Rename it", mode: "brief", parentWorkstreamId: "w", parentTileId: "s", topicId: "t1" }));
  });

  it("asks where it would work again when the topic or repository changes, not for the goal", async () => {
    const { preview, onStart } = open();
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(1));
    type("start-goal", "x");
    type("start-topic", "__new__");
    expect(screen.getByTestId("start-submit")).toBeDisabled();
    type("start-new-topic", "Trip");
    type("start-repo", "p2");
    await waitFor(() => expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ newTopic: "Trip", projectId: "p2" })));
    const calls = preview.mock.calls.length;
    type("start-goal", "longer");
    await new Promise((r) => setTimeout(r, 160));
    expect(preview).toHaveBeenCalledTimes(calls);
    type("start-place", "folder");
    fireEvent.keyDown(screen.getByTestId("start-goal"), { key: "Enter", metaKey: true });
    expect(onStart, "not before it has shown what stays behind there").not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("start-submit")).toBeEnabled());
    fireEvent.keyDown(screen.getByTestId("start-goal"), { key: "Enter", metaKey: true });
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ newTopic: "Trip", place: "folder" })));
    expect(onStart.mock.calls[0][0]).not.toHaveProperty("projectId");
  });

  it("keeps a place chosen by hand when the repository or topic changes", async () => {
    const { onStart } = open();
    type("start-goal", "x");
    await waitFor(() => expect(screen.getByTestId("start-place")).toHaveValue("worktree"));
    type("start-place", "worktree");
    type("start-repo", "p2");
    type("start-topic", "t2");
    await submit();
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ topicId: "t2", projectId: "p2", place: "worktree" })));
  });

  it("offers a brief with the same goal when the conversation can't be copied", async () => {
    const { onStart } = open({ onStart: async (o) => { if (o.mode === "fork") throw new Error("It is unreadable."); } });
    type("start-goal", "Try again");
    fireEvent.click(screen.getByTestId("start-mode-fork"));
    await submit();
    expect(await screen.findByTestId("start-error")).toHaveTextContent("couldn't be copied: It is unreadable. Nothing was changed.");
    fireEvent.click(screen.getByTestId("start-brief-instead"));
    await waitFor(() => expect(onStart).toHaveBeenLastCalledWith(expect.objectContaining({ goal: "Try again", mode: "brief" })));
  });

  it("without a parent only asks for a goal and a place", () => {
    open({ parent: false });
    expect(screen.queryByTestId("start-mode-brief")).toBeNull();
    expect(screen.queryByTestId("start-left-behind")).toBeNull();
  });
});

describe("StartDialog modes (ADR 064)", () => {
  const entries: TemplateEntry[] = BUILTIN_TEMPLATES.map((t) => ({ id: t.id, name: t.name, builtin: true, path: null, template: t, errors: [] }));
  const show = (onStart = vi.fn(async (_o: StartOptions) => {})) => {
    render(
      <StartDialog topicId="t1" topics={[topic("t1", "App")]} projects={[]} onCancel={vi.fn()} onStart={onStart}
        preview={vi.fn(async () => ({ place: "folder" as const, projectId: null, topicId: "t1", leftBehind: 0 }))} templates={async () => entries} />,
    );
    return onStart;
  };

  it("offers Conversation, Pairing and Pipeline in that order, Conversation pressed", () => {
    show();
    const options = screen.getAllByRole("radio").filter((r) => r.getAttribute("data-testid")?.startsWith("start-work-mode-"));
    expect(options.map((o) => o.textContent)).toEqual(["Conversation", "Pairing", "Pipeline"]);
    expect(screen.getByTestId("start-work-mode-conversation")).toHaveAttribute("aria-pressed", "true");
  });

  it("starts a pairing with its mode", async () => {
    const onStart = show();
    fireEvent.click(screen.getByTestId("start-work-mode-pairing"));
    type("start-goal", "Sketch the board");
    await submit();
    await waitFor(() => expect(onStart).toHaveBeenCalledWith({ goal: "Sketch the board", workMode: "pairing", topicId: "t1" }));
  });

  it("asks a pipeline for its template and when, the goal being its main input", async () => {
    const onStart = show();
    fireEvent.click(screen.getByTestId("start-work-mode-pipeline"));
    expect(await screen.findByTestId("pipeline-template")).toHaveValue("one-task");
    expect(screen.queryByTestId("pipeline-input-prompt")).toBeNull();
    expect(screen.getByTestId("start-goal-label")).toHaveTextContent("Prompt");
    type("pipeline-template", "feature");
    expect(screen.getByTestId("start-goal-label")).toHaveTextContent("Idea");
    type("pipeline-template", "one-task");
    type("start-goal", "Summarise my PRs");
    fireEvent.click(screen.getByTestId("pipeline-when-schedule"));
    type("schedule-frequency", "minutes");
    type("schedule-every", "2");
    expect(await screen.findByTestId("start-pipeline-problem")).toHaveTextContent("5 minutes");
    expect(screen.getByTestId("start-submit")).toBeDisabled();
    type("schedule-every", "30");
    await submit();
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({
      goal: "Summarise my PRs", workMode: "pipeline",
      pipeline: { templateId: "one-task", inputs: {}, startAt: null, when: "schedule", frequency: { kind: "interval", minutes: 30 } },
    })));
  });

  it("offers the monitor templates, each with its inputs and topic, and starts one on events", async () => {
    const onStart = show();
    fireEvent.click(screen.getByTestId("start-work-mode-pipeline"));
    const select = await screen.findByTestId("pipeline-template");
    expect([...(select as HTMLSelectElement).options].map((o) => o.value)).toEqual(["one-task", "feature", "ado-pipeline-watch", "pr-reviews", "sync-server"]);
    type("pipeline-template", "pr-reviews");
    expect(screen.getByTestId("pipeline-input-repository")).toBeTruthy();
    expect(screen.getByTestId("start-template-topic")).toHaveTextContent("PR reviews");
    type("pipeline-template", "sync-server");
    expect(screen.getByTestId("pipeline-input-key")).toBeTruthy();
    type("pipeline-template", "ado-pipeline-watch");
    expect(screen.getByTestId("start-template-topic")).toHaveTextContent("ADO pipelines");
    expect(screen.queryByTestId("start-topic")).toBeNull();
    expect(screen.getByTestId("pipeline-when-event")).toBeChecked();
    expect(screen.getByTestId("start-goal-label")).toHaveTextContent("Goal");
    type("start-goal", "Watch the build");
    expect(await screen.findByTestId("start-pipeline-problem")).toHaveTextContent("Fill in Pipeline link.");
    type("pipeline-input-pipeline", "https://dev.azure.com/o/p/_build?definitionId=5");
    await submit();
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({
      workMode: "pipeline",
      pipeline: expect.objectContaining({ templateId: "ado-pipeline-watch", when: "event", inputs: expect.objectContaining({ pipeline: "https://dev.azure.com/o/p/_build?definitionId=5", triage: "on" }) }),
    })));
  });
});

describe("StartDialog from the sidebar (ADR 064)", () => {
  it("offers a topic of its own, as the one box does, and starts there", async () => {
    const onStart = vi.fn(async (_o: StartOptions) => {});
    render(
      <StartDialog topicId="" topics={[topic("t1", "App")]} projects={[]} onCancel={vi.fn()} onStart={onStart}
        preview={vi.fn(async () => ({ place: "folder" as const, projectId: null, topicId: null, leftBehind: 0 }))} />,
    );
    expect(screen.getByTestId("start-topic")).toHaveValue("");
    expect(screen.getByRole("option", { name: "Its own topic" })).toBeInTheDocument();
    type("start-goal", "Plan the trip");
    await submit();
    await waitFor(() => expect(onStart).toHaveBeenCalledWith({ goal: "Plan the trip" }));
  });
});

describe("StartDialog in an existing worktree", () => {
  const open = (worktrees: (id: string) => Promise<Array<{ path: string; branch: string | null }>>) => {
    const onStart = vi.fn(async (_o: StartOptions) => {});
    const preview = vi.fn(async (o: StartOptions) => ({ place: o.place ?? ("worktree" as const), projectId: o.projectId ?? "p1", topicId: null, leftBehind: 0 }));
    render(
      <StartDialog topicId="" topics={[]} projects={[repo("p1", "app"), repo("p2", "kaksin")]} onCancel={vi.fn()} onStart={onStart}
        preview={preview} worktrees={vi.fn(worktrees)} />,
    );
    return { onStart, preview };
  };

  it("lists the repository's worktrees, chooses the first, and starts in the one picked", async () => {
    const lists: Record<string, Array<{ path: string; branch: string | null }>> = {
      p1: [{ path: "/wt/dark-mode", branch: "alejandroe/dark-mode" }, { path: "/wt/spike", branch: null }],
      p2: [{ path: "/wt/kaksin-fix", branch: "fix" }],
    };
    const { onStart, preview } = open(async (id) => lists[id]);
    type("start-goal", "Finish dark mode");
    type("start-place", "existing");
    type("start-repo", "p1");
    await waitFor(() => expect(screen.getByTestId("start-worktree")).toHaveValue("/wt/dark-mode"));
    expect(screen.getByRole("option", { name: "alejandroe/dark-mode · dark-mode" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "spike (detached)" })).toBeInTheDocument();
    // Nothing is asked about a place with no worktree chosen yet.
    expect(preview.mock.calls.every(([o]) => o.place !== "existing" || !!o.worktreePath)).toBe(true);
    type("start-worktree", "/wt/spike");
    await submit();
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ place: "existing", projectId: "p1", worktreePath: "/wt/spike" })));
    // Another repository: its own worktrees.
    type("start-repo", "p2");
    await waitFor(() => expect(screen.getByTestId("start-worktree")).toHaveValue("/wt/kaksin-fix"));
  });

  it("says when the repository has no other worktrees, and can't start", async () => {
    open(async () => []);
    type("start-goal", "Anything");
    type("start-place", "existing");
    type("start-repo", "p1");
    await screen.findByTestId("start-no-worktrees");
    expect(screen.getByTestId("start-submit")).toBeDisabled();
  });

  describe("reviewing a PR (ADR 069)", () => {
    const link = "https://github.com/me/app/pull/4";
    const review = (over: Partial<Parameters<typeof StartDialog>[0]> = {}) => {
      const onStart = vi.fn(async () => {});
      render(<StartDialog topicId="" topics={[]} projects={[repo("p1", "app")]} preview={vi.fn(async () => ({ place: "folder" as const, projectId: null, topicId: null, leftBehind: 0 }))} onStart={onStart} onCancel={vi.fn()}
        watchedPrs={async () => [{ projectId: "p1", repoName: "app", prId: 4, title: "Better", author: "Ana", url: link }]} {...over} />);
      return onStart;
    };

    it("takes a PR you watch, with the background review on unless you turn it off", async () => {
      const onStart = review();
      fireEvent.click(screen.getByTestId("start-work-mode-pairing"));
      expect(screen.getByTestId("start-goal")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("start-pair-review"));
      expect(screen.queryByTestId("start-goal")).toBeNull();
      expect(screen.queryByTestId("start-place")).toBeNull();
      expect(screen.getByTestId("start-submit")).toBeDisabled();
      type("start-pr-url", "https://example.com");
      expect(screen.getByTestId("start-pr-problem")).toBeInTheDocument();
      fireEvent.change(await screen.findByTestId("start-pr-watched"), { target: { value: link } });
      expect(screen.getByTestId("start-pr-background")).toBeChecked();
      fireEvent.click(screen.getByTestId("start-pr-background"));
      fireEvent.click(screen.getByTestId("start-submit"));
      await waitFor(() => expect(onStart).toHaveBeenCalledWith({ goal: `Review ${link}`, workMode: "pairing", review: { url: link, background: false, models: DEFAULT_REVIEWERS } }));
    });

    it("opens on the Inbox's PR, and offers to import a repository you don't have", async () => {
      const onImportRepo = vi.fn();
      review({ reviewUrl: link, onImportRepo, onStart: async () => { throw new Error("NOT_IMPORTED: app"); } });
      expect(screen.getByTestId("start-pr-url")).toHaveValue(link);
      fireEvent.click(screen.getByTestId("start-submit"));
      expect(await screen.findByTestId("start-not-imported")).toHaveTextContent("isn't one of your repositories");
      fireEvent.click(screen.getByTestId("start-import-repo"));
      expect(onImportRepo).toHaveBeenCalled();
    });
  });
});
