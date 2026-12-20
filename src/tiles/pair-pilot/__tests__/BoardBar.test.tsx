import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardBar } from "../BoardBar";

afterEach(cleanup);

describe("BoardBar (ADR 062)", () => {
  it("names the board's type; Export offers the type's formats and a folder (default design)", async () => {
    const onExport = vi.fn(async () => ({ ok: true as const, path: "design/login.svg" }));
    render(<BoardBar type="sketch" canExport onExport={onExport} />);
    expect(screen.getByTestId("pp-board-type").textContent).toBe("Sketch board");
    fireEvent.click(screen.getByTestId("pp-board-export"));
    const options = [...(screen.getByTestId("pp-export-format") as HTMLSelectElement).options].map((o) => o.value);
    expect(options).toEqual(["excalidraw", "svg", "png"]);
    expect((screen.getByTestId("pp-export-folder") as HTMLInputElement).value).toBe("design");
    fireEvent.change(screen.getByTestId("pp-export-format"), { target: { value: "svg" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("pp-export-go"));
    });
    expect(onExport).toHaveBeenCalledWith("svg", "design");
    expect(screen.getByTestId("pp-export-result").textContent).toBe("Exported to design/login.svg");
  });

  it("a Notes board exports as Markdown; a failure is said; no export while it can't", async () => {
    const onExport = vi.fn(async () => ({ ok: false as const, error: "Not exported: your latest change isn't saved." }));
    const view = render(<BoardBar type="notes" canExport onExport={onExport} />);
    expect(screen.getByTestId("pp-board-type").textContent).toBe("Notes board");
    fireEvent.click(screen.getByTestId("pp-board-export"));
    expect([...(screen.getByTestId("pp-export-format") as HTMLSelectElement).options].map((o) => o.value)).toEqual(["md"]);
    fireEvent.change(screen.getByTestId("pp-export-folder"), { target: { value: "docs" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("pp-export-go"));
    });
    expect(onExport).toHaveBeenCalledWith("md", "docs");
    expect(screen.getByTestId("pp-export-result").textContent).toMatch(/isn't saved/);
    view.rerender(<BoardBar type="notes" canExport={false} notice="board:plan changed meanwhile: it shows what's there now." onExport={onExport} />);
    expect(screen.queryByTestId("pp-board-export")).toBeNull();
    expect(screen.getByTestId("pp-board-notice").textContent).toMatch(/changed meanwhile/);
  });
});
