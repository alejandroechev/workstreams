import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PipelineSetupForm } from "../PipelineSetupForm";
import { BUILTIN_TEMPLATES, type TemplateEntry } from "../../../domain/pipelines";
import { defaultSetup } from "../../../domain/pipeline-setup";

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
