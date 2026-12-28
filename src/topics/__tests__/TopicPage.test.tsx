import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { TopicPage } from "../TopicPage";
import { MemoryBackend } from "../../backend/memory-backend";
import type { Tag, Topic } from "../../domain/topics";
import type { Project, Workstream } from "../../domain/types";

let backend: MemoryBackend;
let topicId: string;
let projects: Project[];
beforeEach(async () => {
  backend = new MemoryBackend();
  projects = [await backend.createProject("app", "/app"), await backend.createProject("site", "/site")];
  const ws = await backend.createWorkstream("Flights", "/w", { projectId: projects[0].id });
  topicId = ws.topic_id;
  const old = await backend.createWorkstream("Weather", "/x", { topicId });
  Object.assign(old, { outcome: "Pack layers" });
  await backend.updateWorkstream(old.id, { status: "archived" });
});
afterEach(cleanup);

/** The page over a real in-memory backend, reloading as App does. */
function Page({ on }: { on: Record<string, (value?: never) => void> }) {
  const [state, setState] = useState<{ topic: Topic; tags: Tag[]; workstreams: Workstream[] } | null>(null);
  const load = async () => {
    const topic = (await backend.topics().list()).find((t) => t.id === topicId)!;
    setState({ topic, tags: await backend.topics().listTags(), workstreams: await backend.listWorkstreams() });
  };
  useEffect(() => { void load(); }, []);
  if (!state) return null;
  return (
    <TopicPage {...state} allWorkstreams={state.workstreams} projects={projects} statusOf={() => "Waiting for you"} port={backend.topics()} onChanged={() => void load()}
      onOpenWorkstream={on.open as never} onNewWorkstream={on.create} onOpenLink={on.link as never} onClose={on.close} />
  );
}
const show = async () => {
  const on = { open: vi.fn(), create: vi.fn(), link: vi.fn(), close: vi.fn() };
  render(<Page on={on} />);
  await screen.findByTestId("topic-page");
  return on;
};
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

it("shows active workstreams with their status and archived ones with their outcome", async () => {
  const on = await show();
  expect(within(screen.getByTestId("topic-active")).getByText("Flights")).toBeInTheDocument();
  expect(screen.getByText("Waiting for you")).toBeInTheDocument();
  expect(screen.getByTestId("topic-archived")).toHaveTextContent("Weather · Pack layers");
  fireEvent.click(within(screen.getByTestId("topic-archived")).getByText("Reopen"));
  fireEvent.click(screen.getByText("Flights"));
  expect(on.open).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("topic-archive")).toBeNull();
});

it("renames the topic from its pencil: Enter saves, Escape and an empty name undo", async () => {
  await show();
  const field = screen.getByTestId("topic-name");
  const saved = async () => (await backend.topics().list()).find((t) => t.id === topicId)!.name;
  fireEvent.click(screen.getByTestId("topic-rename"));
  expect(field).toHaveFocus();
  type("topic-name", " Madrid trip ");
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(async () => expect(await saved()).toBe("Madrid trip"));
  await waitFor(() => expect(field).toHaveValue("Madrid trip"));
  type("topic-name", "Oops");
  fireEvent.keyDown(field, { key: "Escape" });
  expect(field).toHaveValue("Madrid trip");
  type("topic-name", "  ");
  fireEvent.blur(field);
  expect(field).toHaveValue("Madrid trip");
  expect(await saved()).toBe("Madrid trip");
});

it("adds to the log, marks what is replaced, and erases only after asking", async () => {
  await show();
  type("log-text", "Travel in February");
  fireEvent.click(screen.getByTestId("log-add"));
  await screen.findByTestId("log-entry-1");
  type("log-text", "Travel in March");
  type("log-replaces", "1");
  fireEvent.click(screen.getByTestId("log-add"));
  await waitFor(() => expect(screen.getByTestId("log-entry-1")).toHaveTextContent("replaced by #2"));
  expect(screen.getByTestId("log-entry-1")).toHaveAttribute("data-current", "false");
  expect(screen.getByTestId("log-entry-2")).toHaveTextContent("You");
  fireEvent.click(screen.getByTestId("log-erase-2"));
  fireEvent.click(screen.getByText("Keep"));
  expect(screen.getByTestId("log-entry-2")).toHaveTextContent("Travel in March");
  fireEvent.click(screen.getByTestId("log-erase-2"));
  fireEvent.click(screen.getByTestId("log-erase-confirm-2"));
  await waitFor(() => expect(screen.getByTestId("log-entry-2")).toHaveTextContent("Erased"));
  expect(screen.queryByText("Travel in March")).toBeNull();
  expect(screen.queryByTestId("log-erase-2")).toBeNull();
});

it("edits tags, repositories, links and the name", async () => {
  const on = await show();
  type("topic-add-tag", "__new__");
  type("topic-new-tag", "Personal");
  fireEvent.keyDown(screen.getByTestId("topic-new-tag"), { key: "Enter" });
  expect(await screen.findByLabelText("Remove tag Personal")).toBeInTheDocument();
  type("topic-add-repo", projects[1].id);
  fireEvent.click(await screen.findByTestId(`topic-default-repo-${projects[1].id}`));
  await waitFor(() => expect(screen.getByTestId(`topic-default-repo-${projects[1].id}`)).toBeChecked());
  type("link-url", "nonsense");
  fireEvent.click(screen.getByTestId("link-add"));
  expect(await screen.findByTestId("topic-error")).toHaveTextContent("http");
  type("link-title", "Fares");
  type("link-url", "https://fares.test");
  fireEvent.click(screen.getByTestId("link-add"));
  fireEvent.click(await screen.findByText("Fares"));
  expect(on.link).toHaveBeenCalledWith("https://fares.test");
  type("topic-name", "Madrid 2027");
  fireEvent.blur(screen.getByTestId("topic-name"));
  await waitFor(async () => expect((await backend.topics().list())[0].name).toBe("Madrid 2027"));
  fireEvent.click(screen.getByLabelText("Remove link Fares"));
  fireEvent.click(screen.getByLabelText("Remove app"));
  fireEvent.click(screen.getByLabelText("Remove tag Personal"));
  await waitFor(async () => expect((await backend.topics().list())[0]).toMatchObject({ links: [], tag_ids: [], project_ids: [projects[1].id] }));
});

it("archives a topic with its last workstream, log or not, and can restore it", async () => {
  await backend.topics().addLog(topicId, "known");
  for (const ws of await backend.listWorkstreams()) await backend.updateWorkstream(ws.id, { status: "archived" });
  await show();
  fireEvent.click(await screen.findByText("Restore topic"));
  fireEvent.click(await screen.findByText("Archive topic"));
  expect(await screen.findByText("Restore topic")).toBeInTheDocument();
});
