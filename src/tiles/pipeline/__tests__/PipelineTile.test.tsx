import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BackendProvider } from "../../../backend/context";
import { MemoryBackend } from "../../../backend/memory-backend";
import { PipelineTile } from "../PipelineTile";
import { BUILTIN_TEMPLATES, defaultConfig } from "../../../domain/pipelines";

const handlers = vi.hoisted(() => new Map<string, Set<(e: { payload: unknown }) => void>>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  }),
}));
// The memory backend's events reach the mocked listen, as the app's do.
(window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (event, payload) =>
  handlers.get(event)?.forEach((h) => h({ payload }));

async function setup(seed?: (backend: MemoryBackend) => Promise<unknown>) {
  const backend = new MemoryBackend();
  await seed?.(backend);
  const ws = await backend.createWorkstream("digest", "/work");
  const tile = await backend.createTile(ws.id, "pipeline", "Pipeline", "{}");
  await backend.updateWorkstream(ws.id, { mode: "pipeline" });
  const p = backend.pipelines();
  p.delayMs = 1;
  const view = render(
    <BackendProvider backend={backend}>
      <PipelineTile tileId={tile.id} workstreamId={ws.id} />
    </BackendProvider>,
  );
  return { backend, ws, tile, p, view };
}

const feature = () => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "feature")!, { idea: "Dark mode" });

describe("PipelineTile (ADR 064)", () => {
  it("reloads the run's messages on every run event, though the run itself didn't change", async () => {
    const { p, ws } = await setup();
    p.setScript([{ step: "task", outcome: "hold" }]);
    await p.start(ws.id, defaultConfig(BUILTIN_TEMPLATES[0], { prompt: "Go" }));
    await screen.findByTestId("pipeline-steps");
    await waitFor(() => expect(p.spawnLog().length).toBe(1));
    const reads = vi.spyOn(p, "run");
    await waitFor(() => expect(reads).not.toHaveBeenCalled());
    (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__("pipeline-run", { id: "x" });
    await waitFor(() => expect(reads).toHaveBeenCalled());
  });

  it("asks for a pipeline first: One task preselected with its prompt, then starts it now", async () => {
    const { p, ws } = await setup();
    await screen.findByText("Choose a pipeline");
    expect((screen.getByTestId("pipeline-template") as HTMLSelectElement).value).toBe("one-task");
    expect(screen.getByTestId("pipeline-input-prompt")).toBeTruthy();
    expect(screen.queryByTestId("pipeline-input-idea")).toBeNull();
    expect((screen.getByTestId("pipeline-setup-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("pipeline-input-prompt"), { target: { value: "Summarise my PRs" } });
    fireEvent.click(screen.getByTestId("pipeline-setup-save"));
    await waitFor(async () => expect((await p.runs(ws.id))[0]?.status).toBe("done"));
    await screen.findByTestId("pipeline-answer-shown");
    expect(screen.getByTestId("pipeline-step-task").getAttribute("data-state")).toBe("done");
    expect(screen.getByTestId("pipeline-schedule").textContent).toBe("Runs when you press Run");
  });

  it("shows Feature's idea input, the steps to start from with the files that exist, and a schedule's presets", async () => {
    const { p, ws } = await setup();
    const session = p.sessionOf(ws.id, true)!;
    p.seedSessionFile(session, "files/features/dark-mode/grill-me.md");
    fireEvent.change(await screen.findByTestId("pipeline-template"), { target: { value: "feature" } });
    fireEvent.change(screen.getByTestId("pipeline-input-idea"), { target: { value: "Dark mode" } });
    await screen.findByTestId("pipeline-existing-grill");
    const spec = within(screen.getByTestId("pipeline-start-step-spec")).getByRole("radio");
    fireEvent.click(spec);
    expect(screen.getByTestId("pipeline-start-step-grill").getAttribute("data-skipped")).toBe("true");
    fireEvent.click(screen.getByTestId("pipeline-when-schedule"));
    fireEvent.change(screen.getByTestId("schedule-frequency"), { target: { value: "minutes" } });
    fireEvent.change(screen.getByTestId("schedule-every"), { target: { value: "3" } });
    expect((screen.getByTestId("pipeline-setup-save") as HTMLButtonElement).title).toMatch(/5 minutes/);
    fireEvent.change(screen.getByTestId("schedule-every"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("pipeline-setup-save"));
    await screen.findByTestId("pipeline-schedule");
    expect(screen.getByTestId("pipeline-schedule").textContent).toMatch(/^Every 30 minutes · next/);
    expect(await p.runs(ws.id)).toHaveLength(0);
    expect((await p.settings(ws.id))!.frequency).toEqual({ kind: "interval", minutes: 30 });
  });

  it("acts on a waiting gate, lists past runs, and saves the steps as a template", async () => {
    const { p, ws } = await setup();
    p.setScript([{ outcome: "ok" }]);
    await act(async () => {
      await p.start(ws.id, feature());
    });
    await screen.findByTestId("pipeline-gate");
    expect(screen.getByTestId("pipeline-headline").textContent).toBe("Waiting for you");
    expect(screen.getByTestId("pipeline-step-grill").getAttribute("data-state")).toBe("done");
    fireEvent.click(screen.getByTestId("pipeline-request-changes"));
    fireEvent.change(screen.getByTestId("pipeline-banner-text"), { target: { value: "Ask about contrast" } });
    fireEvent.click(screen.getByTestId("pipeline-request-changes"));
    await waitFor(() => expect(p.spawnLog().some((s) => s.prompt.includes("Ask about contrast"))).toBe(true));
    await screen.findByTestId("pipeline-approve");
    fireEvent.click(screen.getByTestId("pipeline-approve"));
    await waitFor(() => expect(screen.getByTestId("pipeline-step-spec").getAttribute("data-state")).not.toBe("not_started"));
    expect(screen.getAllByTestId("pipeline-log-entry").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("pipeline-save-template"));
    fireEvent.change(screen.getByTestId("pipeline-template-name-input"), { target: { value: "My feature" } });
    fireEvent.click(screen.getByTestId("pipeline-template-name-save"));
    await screen.findByTestId("pipeline-notice");
    expect((await p.templates()).some((t) => t.id === "my-feature")).toBe(true);
    fireEvent.click(screen.getByTestId("pipeline-stop"));
    await waitFor(() => expect(screen.getByTestId("pipeline-headline").textContent).toBe("Stopped"));
    expect(within(screen.getByTestId("pipeline-runs")).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("pipeline-run-now"));
    await waitFor(async () => expect(await p.runs(ws.id)).toHaveLength(2));
  });

  it("answers a question, retries a failure, goes on after a pause and pauses the schedule", async () => {
    const { p, ws } = await setup();
    p.setScript([{ step: "task", times: 1, outcome: "needs_input" }, { step: "task", times: 2, outcome: "crash" }]);
    await act(async () => {
      await p.start(ws.id, defaultConfig(BUILTIN_TEMPLATES[0], { prompt: "Go" }));
    });
    await waitFor(() => expect(screen.getByTestId("pipeline-gate").getAttribute("data-gate")).toBe("question"));
    fireEvent.change(screen.getByTestId("pipeline-banner-text"), { target: { value: "the blue one" } });
    fireEvent.click(screen.getByTestId("pipeline-answer"));
    await waitFor(() => expect(screen.getByTestId("pipeline-gate").getAttribute("data-gate")).toBe("failure"));
    fireEvent.click(screen.getByTestId("pipeline-retry"));
    await waitFor(() => expect(screen.getByTestId("pipeline-headline").textContent).toBe("Done"));
    await act(async () => {
      await p.setSchedule(ws.id, { kind: "interval", minutes: 60 });
    });
    fireEvent.click(screen.getByTestId("pipeline-run-now"));
    await screen.findByTestId("pipeline-pause-schedule");
    fireEvent.click(screen.getByTestId("pipeline-pause-schedule"));
    await waitFor(async () => expect((await p.settings(ws.id))!.paused).toBe(true));
    const session = p.sessionOf(ws.id, false)!;
    await waitFor(() => expect(screen.getByTestId("pipeline-headline").textContent).toBe("Done"));
    p.setSessionOpen(session, true);
    fireEvent.click(screen.getByTestId("pipeline-run-now"));
    await screen.findByTestId("pipeline-continue");
    p.setSessionOpen(session, false);
    fireEvent.click(screen.getByTestId("pipeline-continue"));
    await waitFor(() => expect(screen.getByTestId("pipeline-headline").textContent).toBe("Done"));
    fireEvent.click(screen.getByTestId("pipeline-edit"));
    await screen.findByText("Change the pipeline");
    fireEvent.click(screen.getByText("Cancel"));
    await screen.findByTestId("pipeline-template-name");
  });

  it("lists an invalid template file with its error", async () => {
    const backend = new MemoryBackend();
    backend.pipelines().seedTemplateFile({ id: "broken", name: "broken", builtin: false, path: "~/.workstreams/pipelines/broken.yaml", template: null, errors: ["steps[0].type: must be prompt or gate"] });
    const ws = await backend.createWorkstream("w", "/w");
    render(<BackendProvider backend={backend}><PipelineTile tileId="t" workstreamId={ws.id} /></BackendProvider>);
    expect((await screen.findByTestId("pipeline-template-error-broken")).textContent).toMatch(/steps\[0\]\.type/);
    expect([...(screen.getByTestId("pipeline-template") as HTMLSelectElement).options].map((o) => o.value)).toEqual(["one-task", "feature", "ado-pipeline-watch", "pr-reviews", "sync-server"]);
  });
});

describe("PipelineTile settings (ADR 064)", () => {
  it("adds an event prompt after Implement to the current run and the next ones", async () => {
    const { p, ws } = await setup();
    p.setScript([{ outcome: "hold" }]);
    const config = feature();
    config.skip = { grill: true, "grill-gate": true, spec: true, "acceptance-gate": true, plan: true };
    let runId = "";
    await act(async () => {
      runId = (await p.start(ws.id, config)).id;
    });
    fireEvent.click(await screen.findByTestId("pipeline-settings"));
    fireEvent.click(screen.getByTestId("pipeline-config-add-event"));
    fireEvent.change(screen.getByLabelText("When"), { target: { value: "after:implement" } });
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Post a summary" } });
    fireEvent.click(screen.getByTestId("pipeline-settings-save"));
    await waitFor(() => expect(screen.queryByTestId("pipeline-settings-panel")).toBeNull());
    expect((await p.run(runId)).run.config.events).toEqual([{ id: "prompt-1", when: "after:implement", text: "Post a summary" }]);
    expect((await p.settings(ws.id))!.config.events).toHaveLength(1);
    p.setScript([]);
    p.release(runId);
    await waitFor(() => expect(p.spawnLog(runId).some((s) => s.eventId === "prompt-1")).toBe(true));
  });
});

describe("PipelineTile for a thread that runs on a picked event", () => {
  it("opens Change on what it watches, and changes it", async () => {
    let first = "";
    let second = "";
    const { p, ws } = await setup(async (b) => {
      first = (await b.createProject("Demo", "/demo")).id;
      second = (await b.createProject("Other", "/other")).id;
    });
    await act(async () => p.setSettings(ws.id, { ...defaultConfig(BUILTIN_TEMPLATES[0], { prompt: "Reply" }), trigger: { source: "pr_event", subject: first } }));
    await waitFor(() => expect(screen.getByTestId("pipeline-schedule").textContent).toBe("On a pull request event about Demo"));
    fireEvent.click(screen.getByTestId("pipeline-edit"));
    expect((screen.getByTestId("pipeline-when-event") as HTMLInputElement).checked).toBe(true);
    const watch = screen.getByTestId("pipeline-event-watch") as HTMLSelectElement;
    expect(watch.value).toBe(first);
    fireEvent.change(watch, { target: { value: second } });
    fireEvent.click(screen.getByTestId("pipeline-setup-save"));
    await waitFor(async () => expect((await p.settings(ws.id))!.config.trigger).toEqual({ source: "pr_event", subject: second }));
    expect((await p.settings(ws.id))!.config.inputs).toEqual({ prompt: "Reply" });
  });
});

describe("PipelineTile for a monitor thread", () => {
  it("shows what it watches, its events with a skip's reason, and pauses its events", async () => {
    const { p, ws } = await setup();
    const config = { ...defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "pr-reviews")!, { repository: "repo-1" }), limits: { cap24h: 1, timeoutMinutes: 60, keepRuns: 10 } };
    await p.setSettings(ws.id, config);
    const at = Date.now();
    await act(async () => {
      await p.deliverEvent({ source: "pr_event", subject: "repo-1", dedupKey: "c1", title: "A comment on PR 9", at });
      await p.deliverEvent({ source: "pr_event", subject: "repo-1", dedupKey: "c2", title: "A vote on PR 9", at: at + 1 });
    });
    await waitFor(() => expect(screen.getByTestId("pipeline-schedule").textContent).toMatch(/On a pull request event about repo-1/));
    await waitFor(() => expect(screen.getByTestId("pipeline-events").textContent).toMatch(/A vote on PR 9/));
    const events = await p.events(ws.id);
    expect(screen.getByTestId(`pipeline-event-${events[0].id}`).getAttribute("data-status")).toBe("skipped");
    expect(screen.getByTestId(`pipeline-event-${events[0].id}`).textContent).toMatch(/cap of 1/);
    fireEvent.click(screen.getByTestId("pipeline-pause-schedule"));
    await waitFor(async () => expect((await p.settings(ws.id))?.paused).toBe(true));
    expect(screen.getByTestId("pipeline-pause-schedule").textContent).toMatch(/Resume events/);
  });

  it("names the repository a PR reviews thread watches, not its id", async () => {
    let repo = "";
    const { p, ws } = await setup(async (b) => { repo = (await b.createProject("Demo", "/demo")).id; });
    await act(async () => p.setSettings(ws.id, defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "pr-reviews")!, { repository: repo })));
    await waitFor(() => expect(screen.getByTestId("pipeline-schedule").textContent).toBe("On a pull request event about Demo"));
    fireEvent.click(screen.getByTestId("pipeline-settings"));
    expect(screen.getByTestId("pipeline-config-subject").textContent).toBe("Demo");
  });

  it("keeps a trigger turned off during a run off the next time its settings open", async () => {
    const { p, ws } = await setup();
    p.setScript([{ outcome: "hold" }]);
    const config = defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "ado-pipeline-watch")!, { pipeline: "o/p/1", triage: "on" });
    const run = await p.start(ws.id, config);
    fireEvent.click(await screen.findByTestId("pipeline-settings"));
    fireEvent.click(screen.getByTestId("pipeline-config-trigger"));
    fireEvent.click(screen.getByTestId("pipeline-settings-save"));
    await waitFor(() => expect(screen.queryByTestId("pipeline-settings-panel")).toBeNull());
    expect((await p.settings(ws.id))!.config.trigger ?? null).toBeNull();
    expect((await p.run(run.id)).run.config.trigger?.subject).toBe("o/p/1");
    fireEvent.click(screen.getByTestId("pipeline-settings"));
    expect((screen.getByTestId("pipeline-config-trigger") as HTMLInputElement).checked).toBe(false);
  });

  it("says why a thread's pipeline isn't checked", async () => {
    const { p, ws } = await setup();
    await p.setSettings(ws.id, defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "ado-pipeline-watch")!, { pipeline: "not a link" }));
    const saved = (await p.settings(ws.id))!;
    vi.spyOn(p, "settings").mockResolvedValue({ ...saved, lastError: "Not checked: “not a link” isn't an Azure DevOps pipeline link." });
    act(() => handlers.get("state-changed")?.forEach((h) => h({ payload: {} })));
    await waitFor(() => expect(screen.getByTestId("pipeline-schedule").textContent).toContain("Not checked: “not a link”"));
  });

  it("offers to choose the pipeline again when its settings can't be read, and says why", async () => {
    const { ws, backend, tile, view } = await setup();
    view.unmount();
    vi.spyOn(backend.pipelines(), "settings").mockRejectedValue(new Error("expected value at line 1"));
    render(<BackendProvider backend={backend}><PipelineTile tileId={tile.id} workstreamId={ws.id} /></BackendProvider>);
    await screen.findByText("Choose a pipeline");
    expect((await screen.findByRole("alert")).textContent).toContain("expected value at line 1");
  });
});
