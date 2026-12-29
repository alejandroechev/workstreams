import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AsksList, MoveDialog, TagsDialog } from "../SidebarExtras";
import type { AgentAsk } from "../../domain/start-workstream";
import type { Topic } from "../../domain/topics";

afterEach(cleanup);

const topic = (id: string, name: string, over: Partial<Topic> = {}): Topic => ({ id, name, status: "active", default_project_id: null, tag_ids: [], project_ids: [], links: [], log_count: 0, ...over });
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

it("AsksList offers the way on that each ask has", () => {
  const ask = (id: string, over: Partial<AgentAsk>): AgentAsk => ({ id, kind: "brief", workstreamId: "w", tileId: "t", status: "asked", data: { name: id }, error: null, ...over });
  const on = { onStartWithoutBrief: vi.fn(), onStartWithBrief: vi.fn(), onReviewFinish: vi.fn(), onDismiss: vi.fn() };
  render(<AsksList nameOf={() => "Parent"} {...on} asks={[ask("a", {}), ask("b", { kind: "fork", status: "failed", error: "broken" }), ask("c", { kind: "finish", status: "ready" }), ask("d", { status: "working" })]} />);
  expect(screen.getByTestId("ask-label-a")).toHaveTextContent("Brief pending, from Parent");
  fireEvent.click(screen.getByTestId("ask-start-a"));
  fireEvent.click(screen.getByTestId("ask-brief-b"));
  fireEvent.click(screen.getByTestId("ask-review-c"));
  fireEvent.click(screen.getByTestId("ask-dismiss-b"));
  for (const handler of Object.values(on)) expect(handler).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("ask-start-d")).toBeNull();
  expect(screen.queryByTestId("ask-dismiss-d")).toBeNull();
});

it("a Finish its agent didn't answer can be written by you", () => {
  const onReviewFinish = vi.fn();
  const failed: AgentAsk = { id: "f", kind: "finish", workstreamId: "w", tileId: "t", status: "failed", data: {}, error: "No answer" };
  render(<AsksList asks={[failed]} nameOf={() => "Tour"} onStartWithoutBrief={vi.fn()} onStartWithBrief={vi.fn()} onReviewFinish={onReviewFinish} onDismiss={vi.fn()} />);
  fireEvent.click(screen.getByTestId("ask-write-f"));
  expect(onReviewFinish).toHaveBeenCalledWith(failed);
});

it("says why a request still waits, until it goes out", () => {
  const waiting: AgentAsk = { id: "a", kind: "brief", workstreamId: "w", tileId: "t", status: "waiting", data: { name: "X" }, error: null };
  const props = { reasons: { a: "Goes out later" }, nameOf: () => "Editor", onStartWithoutBrief: vi.fn(), onStartWithBrief: vi.fn(), onReviewFinish: vi.fn(), onDismiss: vi.fn() };
  const { rerender } = render(<AsksList asks={[waiting]} {...props} />);
  expect(screen.getByTestId("ask-reason-a")).toHaveTextContent("Goes out later");
  rerender(<AsksList asks={[{ ...waiting, status: "asked" }]} {...props} />);
  expect(screen.queryByTestId("ask-reason-a")).toBeNull();
});

it("MoveDialog moves to another topic or a new one", async () => {
  const onMove = vi.fn().mockRejectedValueOnce(new Error("gone")).mockResolvedValue(undefined);
  render(<MoveDialog workstreamName="Flights" topicId="t1" topics={[topic("t1", "Flights"), topic("t2", "Madrid")]} onMove={onMove} onCancel={vi.fn()} />);
  fireEvent.click(screen.getByTestId("move-submit"));
  expect(onMove).toHaveBeenCalledWith({ topicId: "t2" });
  expect(await screen.findByRole("alert")).toHaveTextContent("gone");
  type("move-topic", "__new__");
  expect(screen.getByTestId("move-submit")).toBeDisabled();
  type("move-new-topic", " Trip ");
  fireEvent.click(screen.getByTestId("move-submit"));
  expect(onMove).toHaveBeenLastCalledWith({ newTopic: "Trip" });
});

it("TagsDialog renames, deletes and adds, and shows a refusal", async () => {
  const onRename = vi.fn().mockRejectedValue(new Error("already exists"));
  const onDelete = vi.fn().mockResolvedValue(undefined);
  const onCreate = vi.fn().mockResolvedValue(undefined);
  render(<TagsDialog tags={[{ id: "g", name: "Tools" }]} onRename={onRename} onDelete={onDelete} onCreate={onCreate} onClose={vi.fn()} />);
  type("tag-name-g", "WB");
  fireEvent.blur(screen.getByTestId("tag-name-g"));
  expect(onRename).toHaveBeenCalledWith("g", "WB");
  expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
  fireEvent.click(screen.getByTestId("tag-delete-g"));
  type("tag-new", "Home");
  fireEvent.click(screen.getByText("Add"));
  await waitFor(() => expect(onCreate).toHaveBeenCalledWith("Home"));
  expect(onDelete).toHaveBeenCalledWith("g");
});
