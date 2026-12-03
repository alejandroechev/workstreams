import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PromptImageDialog } from "../PromptImageDialog";

describe("PromptImageDialog", () => {
  afterEach(() => cleanup());

  it("asks for a prompt and a shape (Square by default); Generate waits for a prompt", () => {
    const onGenerate = vi.fn();
    const onCancel = vi.fn();
    render(<PromptImageDialog initial={null} referenceAvailable={false} onCancel={onCancel} onGenerate={onGenerate} />);
    const shapes = screen.getAllByTestId("prompt-image-shape");
    expect(shapes.map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["Square", "true"], ["Landscape", "false"], ["Portrait", "false"]]);
    const generate = screen.getByTestId("prompt-image-generate") as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("prompt-image-input"), { target: { value: "   " } });
    expect(generate.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("prompt-image-input"), { target: { value: "a red fox, flat icon" } });
    fireEvent.click(shapes[1]);
    expect(shapes[1].getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("prompt-image-reference")).toBeNull();
    const qualities = screen.getAllByTestId("prompt-image-quality");
    expect(qualities.map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["Auto", "true"], ["Low", "false"], ["Medium", "false"], ["High", "false"]]);
    fireEvent.click(qualities[3]);
    fireEvent.click(generate);
    expect(onGenerate).toHaveBeenCalledWith("a red fox, flat icon", "landscape", false, "high");
    fireEvent.click(screen.getByTestId("prompt-image-dialog-cancel"));
    expect(onCancel).toHaveBeenCalled();
  });

  it("starts pre-filled, offers the selected image as a reference, and generates with Cmd+Enter", () => {
    const onGenerate = vi.fn();
    render(<PromptImageDialog initial={{ prompt: "a lighthouse", shape: "portrait", quality: "low" }} referenceAvailable onCancel={vi.fn()} onGenerate={onGenerate} />);
    expect((screen.getByTestId("prompt-image-input") as HTMLTextAreaElement).value).toBe("a lighthouse");
    expect(screen.getAllByTestId("prompt-image-shape")[2].getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByTestId("prompt-image-quality")[1].getAttribute("aria-pressed")).toBe("true");
    const reference = screen.getByTestId("prompt-image-reference") as HTMLInputElement;
    expect(reference.checked).toBe(false);
    fireEvent.click(reference);
    fireEvent.keyDown(screen.getByTestId("prompt-image-input"), { key: "Enter", metaKey: true });
    expect(onGenerate).toHaveBeenCalledWith("a lighthouse", "portrait", true, "low");
  });

  it("closes on Escape", () => {
    const onCancel = vi.fn();
    render(<PromptImageDialog initial={null} referenceAvailable={false} onCancel={onCancel} onGenerate={vi.fn()} />);
    fireEvent.keyDown(screen.getByTestId("prompt-image-input"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalled();
  });
});
