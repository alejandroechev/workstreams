import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NewFeatureRunDialog } from "../NewFeatureRunDialog";
import { defaultConfig, type FeatureRunConfig } from "../../../domain/feature-runs";
import type { FeatureRunWorkspace } from "../../../domain/feature-run-engine";

afterEach(cleanup);

function open(opts: { workspace?: Partial<FeatureRunWorkspace>; last?: FeatureRunConfig | null; start?: ReturnType<typeof vi.fn> } = {}) {
  const startFeatureRun = opts.start ?? vi.fn(async (_ws: string, _tile: string | null, config: FeatureRunConfig) => ({ id: "r1", config }));
  const backend = {
    startFeatureRun,
    featureRunWorkspace: vi.fn(async () => ({ directory: "/repo", isWorktree: false, hasRepo: true, branch: "master", dirty: false, ...opts.workspace })),
  };
  const onStarted = vi.fn();
  render(<NewFeatureRunDialog backend={backend as never} workstreamId="w1" workstreamName="workstreams" planTileId="t1" lastConfig={opts.last ?? null} onStarted={onStarted} onClose={vi.fn()} />);
  return { startFeatureRun, onStarted, backend };
}

const sw = (label: string) => screen.getByRole("switch", { name: label });
const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;

describe("New feature run", () => {
  it("shows the agreed defaults, with no worktree option outside a worktree and no presets (AT-1)", async () => {
    const { backend } = open();
    await waitFor(() => expect(backend.featureRunWorkspace).toHaveBeenCalled());
    expect((screen.getByLabelText("What do you want built?") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByLabelText("Model") as HTMLInputElement).placeholder).toBe("Project default");
    expect(radio("A new worktree and branch").checked).toBe(true);
    expect(screen.queryByRole("radio", { name: "This workstream's worktree" })).toBeNull();
    expect(sw("Grill — I answer it").getAttribute("aria-checked")).toBe("true");
    expect(sw("Acceptance tests — I approve them").getAttribute("aria-checked")).toBe("true");
    expect(sw("Plan — I approve it").getAttribute("aria-checked")).toBe("false");
    expect(sw("Before ship — I approve the result").getAttribute("aria-checked")).toBe("true");
    expect(sw("Let the agent stop and ask me").getAttribute("aria-checked")).toBe("true");
    expect(radio("Every gate, question and failure, and when it finishes").checked).toBe(true);
    // Ship can't be skipped (f1).
    expect(screen.getAllByRole("checkbox", { name: /^Skip / })).toHaveLength(5);
    expect(screen.queryByRole("checkbox", { name: "Skip Ship" })).toBeNull();
    expect(screen.queryAllByTestId("feature-run-event-row")).toHaveLength(0);
    expect(within(screen.getByRole("group", { name: "Quick add" })).getAllByRole("button").map((b) => b.textContent)).toEqual([" Event prompt", "draft-pr", "push", "ready", "deploy", "phone-summary"]);
    expect(screen.queryByText(/preset/i)).toBeNull();
  });

  it("offers this workstream's worktree when it is one, and derives the name from the idea until edited", async () => {
    open({ workspace: { isWorktree: true } });
    await screen.findByRole("radio", { name: "This workstream's worktree" });
    fireEvent.change(screen.getByLabelText("What do you want built?"), { target: { value: "Add a CONTRIBUTING.md file" } });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("add-a-contributing-md-file");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "contrib" } });
    fireEvent.change(screen.getByLabelText("What do you want built?"), { target: { value: "Something else" } });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("contrib");
  });

  it("pre-fills the last run's settings with the idea and name empty (AT-2)", async () => {
    open({ last: { ...defaultConfig(), idea: "old", name: "old", phone: "none", gates: { grill: true, acceptance: true, plan: true, ship: true }, events: [{ id: "push", when: "run:finish", text: "Push." }] } });
    expect((screen.getByLabelText("What do you want built?") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
    expect(sw("Plan — I approve it").getAttribute("aria-checked")).toBe("true");
    expect(radio("None").checked).toBe(true);
    expect((screen.getByLabelText("Event prompt id") as HTMLInputElement).value).toBe("push");
  });

  it("warns about uncommitted changes before starting in the folder, then starts (AT-4)", async () => {
    const { startFeatureRun, onStarted, backend } = open({ workspace: { dirty: true } });
    await waitFor(() => expect(backend.featureRunWorkspace).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("What do you want built?"), { target: { value: "Fix it" } });
    fireEvent.click(radio("This workstream's folder"));
    fireEvent.click(screen.getByTestId("feature-run-start"));
    expect(screen.getByTestId("feature-run-dirty-warning").textContent).toContain("uncommitted changes");
    expect(startFeatureRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("feature-run-dirty-confirm"));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(startFeatureRun.mock.calls[0][2]).toMatchObject({ idea: "Fix it", name: "fix-it", where: "folder" });
  });

  it("refuses a chain cycle and bad ids, renames chains and quick-adds (AT-14)", async () => {
    const { startFeatureRun } = open();
    fireEvent.change(screen.getByLabelText("What do you want built?"), { target: { value: "Fix it" } });
    fireEvent.click(screen.getByTestId("feature-run-add-event"));
    fireEvent.click(screen.getByTestId("feature-run-add-event"));
    const ids = () => screen.getAllByLabelText("Event prompt id") as HTMLInputElement[];
    const whens = () => screen.getAllByLabelText("When") as HTMLSelectElement[];
    const texts = () => screen.getAllByLabelText("Prompt") as HTMLInputElement[];
    fireEvent.change(ids()[0], { target: { value: "a" } });
    fireEvent.change(ids()[1], { target: { value: "b" } });
    fireEvent.change(texts()[0], { target: { value: "x" } });
    fireEvent.change(texts()[1], { target: { value: "y" } });
    fireEvent.change(whens()[1], { target: { value: "event:a" } });
    fireEvent.change(whens()[0], { target: { value: "event:b" } });
    fireEvent.click(screen.getByTestId("feature-run-start"));
    expect(screen.getByTestId("feature-run-config-errors").textContent).toContain("a → b → a");
    expect(startFeatureRun).not.toHaveBeenCalled();
    fireEvent.change(whens()[0], { target: { value: "run:finish" } });
    fireEvent.change(ids()[0], { target: { value: "first" } });
    expect(whens()[1].value).toBe("event:first");
    fireEvent.click(screen.getByTestId("feature-run-add-event"));
    expect(screen.getByTestId("feature-run-config-errors").textContent).toContain("has no prompt");
    fireEvent.change(ids()[2], { target: { value: "" } });
    expect(screen.getByTestId("feature-run-config-errors").textContent).toContain("Every event prompt needs an id.");
    fireEvent.change(ids()[2], { target: { value: "b" } });
    expect(screen.getByTestId("feature-run-config-errors").textContent).toContain("The id b is used twice.");
    fireEvent.click(screen.getAllByRole("button", { name: "Remove b" })[1]);
    expect(screen.queryByTestId("feature-run-config-errors")).toBeNull();
    for (const id of ["draft-pr", "push", "ready", "deploy", "phone-summary"]) fireEvent.click(screen.getByTestId(`feature-run-quick-${id}`));
    expect(texts().slice(-5).every((t) => t.value.trim().length > 0)).toBe(true);
  });

  it("shows why a start failed", async () => {
    open({ start: vi.fn(async () => { throw new Error("There is already a folder"); }) });
    fireEvent.change(screen.getByLabelText("What do you want built?"), { target: { value: "Fix it" } });
    fireEvent.click(screen.getByTestId("feature-run-start"));
    expect((await screen.findByTestId("feature-run-start-error")).textContent).toContain("already a folder");
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-6.2-sol" } });
    fireEvent.change(screen.getByLabelText("Model for Review"), { target: { value: "claude-opus-5.5" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Skip Validate" }));
    fireEvent.click(sw("Let the agent stop and ask me"));
    fireEvent.click(radio("Only when the run finishes or fails"));
  });
});

describe("New feature run, a slow folder check", () => {
  it("still warns about a dirty folder when Start comes before the check answers", async () => {
    let answer!: (info: FeatureRunWorkspace) => void;
    const startFeatureRun = vi.fn();
    const backend = { startFeatureRun, featureRunWorkspace: vi.fn(() => new Promise<FeatureRunWorkspace>((r) => { answer = r; })) };
    render(<NewFeatureRunDialog backend={backend as never} workstreamId="w1" planTileId={null} lastConfig={null} onStarted={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("What do you want built?"), { target: { value: "Fix it" } });
    fireEvent.click(screen.getByRole("radio", { name: "This workstream's folder" }));
    fireEvent.click(screen.getByTestId("feature-run-start"));
    answer({ directory: "/repo", isWorktree: false, hasRepo: true, branch: null, dirty: true });
    expect(await screen.findByTestId("feature-run-dirty-warning")).toBeTruthy();
    expect(startFeatureRun).not.toHaveBeenCalled();
  });
});
