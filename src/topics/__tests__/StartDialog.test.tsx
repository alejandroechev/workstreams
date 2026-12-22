import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StartDialog } from "../StartDialog";
import type { StartOptions, StartPreview } from "../../domain/start-workstream";
import type { Topic } from "../../domain/topics";
import type { Project } from "../../domain/types";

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
  const open = (over: { parent?: boolean; preview?: StartPreview; onStart?: (o: StartOptions) => Promise<void> } = {}) => {
    const preview = vi.fn(async () => over.preview ?? { place: "worktree" as const, projectId: "p1", topicId: "t1", leftBehind: 3 });
    const onStart = vi.fn(over.onStart ?? (async () => {}));
    render(
      <StartDialog parent={over.parent === false ? undefined : { workstreamId: "w", tileId: "s", name: "Parent" }} topicId="t1" topics={[topic("t1", "App"), topic("t2", "Kaksin"), topic("t3", "Gone", { status: "archived" })]}
        projects={[repo("p1", "app"), repo("p2", "kaksin")]} preview={preview} onStart={onStart} onCancel={vi.fn()} />,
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
