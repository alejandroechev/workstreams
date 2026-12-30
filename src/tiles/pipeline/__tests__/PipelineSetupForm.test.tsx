import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { PipelineSetupForm } from "../PipelineSetupForm";
import { BUILTIN_TEMPLATES, type TemplateEntry } from "../../../domain/pipelines";
import { defaultSetup, type PipelineSetup } from "../../../domain/pipeline-setup";

const templates: TemplateEntry[] = BUILTIN_TEMPLATES.map((t) => ({ id: t.id, name: t.name, builtin: true, path: null, template: t, errors: [] }));

describe("PipelineSetupForm", () => {
  it("hides the main input when the Start dialog's goal is it, and offers the three whens", () => {
    const onChange = vi.fn();
    render(<PipelineSetupForm templates={templates} value={defaultSetup()} onChange={onChange} mainFromGoal />);
    expect(screen.queryByTestId("pipeline-input-prompt")).toBeNull();
    expect(screen.queryByTestId("pipeline-start-from")).toBeNull();
    expect(screen.getByText("Now")).toBeTruthy();
    expect(screen.getByText("When I press Run")).toBeTruthy();
    expect(screen.getByText("On a schedule")).toBeTruthy();
    fireEvent.click(screen.getByTestId("pipeline-when-manual"));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ when: "manual" }));
    fireEvent.change(screen.getByTestId("pipeline-template"), { target: { value: "feature" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ templateId: "feature", startAt: null }));
  });

  it("picks the step to start from, back to the first one", () => {
    const onChange = vi.fn();
    const value = { ...defaultSetup(), templateId: "feature", startAt: "plan" };
    render(<PipelineSetupForm templates={templates} value={value} onChange={onChange} startFrom existing={{ spec: ["files/features/x/spec.md", "files/features/x/acceptance.md"] }} />);
    expect(screen.getByTestId("pipeline-existing-spec").textContent).toMatch(/spec\.md, acceptance\.md exists/);
    expect(screen.getByTestId("pipeline-start-step-spec").getAttribute("data-skipped")).toBe("true");
    expect(screen.getByTestId("pipeline-start-step-plan").getAttribute("data-skipped")).toBe("false");
    fireEvent.click(screen.getByTestId("pipeline-start-step-grill").querySelector("input")!);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ startAt: null }));
    fireEvent.change(screen.getByTestId("pipeline-input-idea"), { target: { value: "x" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ inputs: { idea: "x" } }));
  });
});

describe("PipelineSetupForm template files", () => {
  it("says which inputs are optional", () => {
    const template = { ...BUILTIN_TEMPLATES[0], id: "mine", inputs: [{ id: "task", label: "Task" }, { id: "who", label: "Reviewer", optional: true }] };
    render(<PipelineSetupForm templates={[{ id: "mine", name: "Mine", builtin: false, path: null, template, errors: [] }]} value={{ ...defaultSetup(), templateId: "mine" }} onChange={vi.fn()} />);
    expect(screen.getByLabelText("Reviewer (optional)")).toBeTruthy();
    expect(screen.getByLabelText("Task")).toBeTruthy();
  });

  it("shows each template's id, and copies the chosen one's", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<PipelineSetupForm templates={templates} value={{ ...defaultSetup(), templateId: "feature" }} onChange={vi.fn()} />);
    expect(within(screen.getByTestId("pipeline-template")).getAllByRole("option").map((o) => o.textContent).slice(0, 2)).toEqual(["One task · one-task (built-in)", "Feature · feature (built-in)"]);
    expect(screen.getByTestId("pipeline-template-id").textContent).toBe("feature");
    fireEvent.click(screen.getByTestId("pipeline-template-copy-id"));
    expect(await screen.findByText("Copied")).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith("feature");
    vi.unstubAllGlobals();
  });

  it("opens a template file, and a broken one, in the editor", () => {
    const onOpenFile = vi.fn();
    const mine: TemplateEntry = { id: "digest", name: "Digest", builtin: false, path: "/h/.workstreams/pipelines/digest.yaml", template: { ...BUILTIN_TEMPLATES[0], id: "digest", name: "Digest" }, errors: [] };
    const broken: TemplateEntry = { id: "bad", name: "bad", builtin: false, path: "/h/.workstreams/pipelines/bad.yaml", template: null, errors: ["steps: required"] };
    render(<PipelineSetupForm templates={[...templates, mine, broken]} value={{ ...defaultSetup(), templateId: "digest" }} onChange={vi.fn()} onOpenFile={onOpenFile} />);
    fireEvent.click(screen.getByTestId("pipeline-template-open"));
    fireEvent.click(screen.getByTestId("pipeline-template-fix-bad"));
    expect(onOpenFile.mock.calls).toEqual([[mine.path], [broken.path]]);
  });
});

describe("PipelineSetupForm monitor templates", () => {
  it("chooses a monitor template with its defaults, offers On an event, and shows what it watches and its topic", () => {
    const onChange = vi.fn();
    const { rerender } = render(<PipelineSetupForm templates={templates} value={defaultSetup()} onChange={onChange} mainFromGoal />);
    fireEvent.change(screen.getByTestId("pipeline-template"), { target: { value: "ado-pipeline-watch" } });
    const chosen = onChange.mock.lastCall![0];
    expect(chosen).toMatchObject({ templateId: "ado-pipeline-watch", when: "event", inputs: { triage: "on", branches: "default", mode: "failures" } });
    rerender(<PipelineSetupForm templates={templates} value={{ ...chosen, inputs: { ...chosen.inputs, pipeline: "https://dev.azure.com/o/p/_build?definitionId=5" } }} onChange={onChange} mainFromGoal />);
    expect((screen.getByTestId("pipeline-when-event") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("pipeline-event-subject").textContent).toBe("o/p/5");
    expect(screen.getByTestId("pipeline-template-topic").textContent).toMatch(/ADO pipelines/);
    fireEvent.change(screen.getByTestId("pipeline-input-triage"), { target: { value: "off" } });
    expect(onChange.mock.lastCall![0].inputs.triage).toBe("off");
    // A failure report's own schedule, read back as its label, or why it can't be.
    expect(screen.getByTestId("pipeline-input-schedule-label").textContent).toBe("every day at 09:00");
    fireEvent.change(screen.getByTestId("pipeline-input-schedule"), { target: { value: "4h" } });
    expect(onChange.mock.lastCall![0].inputs.schedule).toBe("4h");
    rerender(<PipelineSetupForm templates={templates} value={{ ...chosen, inputs: { ...chosen.inputs, schedule: "30h" } }} onChange={onChange} mainFromGoal />);
    expect(screen.getByTestId("pipeline-input-schedule-label").textContent).toContain("1 to 23");
  });

  it("chooses a repository for a project input and hides a secret", () => {
    const onChange = vi.fn();
    const prs = { ...defaultSetup(), templateId: "pr-reviews", when: "event" as const };
    const { rerender } = render(<PipelineSetupForm templates={templates} value={prs} onChange={onChange} projects={[{ id: "repo-1", name: "App" }]} />);
    fireEvent.change(screen.getByTestId("pipeline-input-repository"), { target: { value: "repo-1" } });
    expect(onChange.mock.lastCall![0].inputs.repository).toBe("repo-1");
    rerender(<PipelineSetupForm templates={templates} value={{ ...prs, templateId: "sync-server" }} onChange={onChange} />);
    expect(screen.getByTestId("pipeline-input-key").getAttribute("type")).toBe("password");
  });

  it("asks a template without a trigger for the event and what to watch, a repository or a pipeline", () => {
    const onChange = vi.fn();
    const form = (value: PipelineSetup) => <PipelineSetupForm templates={templates} value={value} onChange={onChange} projects={[{ id: "repo-1", name: "App" }]} />;
    const last = () => onChange.mock.lastCall![0] as PipelineSetup;
    const { rerender } = render(form(defaultSetup({ prompt: "Go" })));
    expect(screen.queryByTestId("pipeline-event-source")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-when-event"));
    expect(last()).toMatchObject({ when: "event", trigger: { source: "pr_event", subject: "" } });
    rerender(form(last()));
    const source = screen.getByTestId("pipeline-event-source");
    expect(within(source).getAllByRole("option").map((o) => o.textContent)).toEqual(["A pull request event", "A failed Azure DevOps pipeline run"]);
    fireEvent.change(screen.getByTestId("pipeline-event-watch"), { target: { value: "repo-1" } });
    expect(last().trigger).toEqual({ source: "pr_event", subject: "repo-1" });
    rerender(form(last()));
    expect((screen.getByTestId("pipeline-event-watch") as HTMLSelectElement).value).toBe("repo-1");
    fireEvent.change(source, { target: { value: "ado_run_failed" } });
    expect(last().trigger).toEqual({ source: "ado_run_failed", subject: "" });
    rerender(form(last()));
    fireEvent.change(screen.getByTestId("pipeline-event-watch"), { target: { value: "https://dev.azure.com/o/p/_build?definitionId=5" } });
    expect(last().trigger).toEqual({ source: "ado_run_failed", subject: "https://dev.azure.com/o/p/_build?definitionId=5" });
  });
});
