import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FeatureRunConfigForm } from "../FeatureRunConfigForm";
import { defaultConfig } from "../../../domain/feature-runs";

afterEach(cleanup);

describe("the run config form", () => {
  it("edits stage models and clears an override", () => {
    const onChange = vi.fn();
    const config = { ...defaultConfig(), stageModels: { review: "gpt-6.2-sol" } };
    render(<FeatureRunConfigForm config={config} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Model for Review"), { target: { value: "" } });
    expect(onChange.mock.calls[0][0].stageModels).toEqual({});
    fireEvent.change(screen.getByLabelText("Model for Grill"), { target: { value: "m" } });
    expect(onChange.mock.calls[1][0].stageModels).toEqual({ review: "gpt-6.2-sol", grill: "m" });
    expect(screen.getByText("your event prompts")).toBeTruthy();
  });
});
