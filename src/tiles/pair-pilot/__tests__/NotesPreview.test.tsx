import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../ui/MarkdownView", () => ({ MarkdownView: ({ children }: { children: string }) => <div data-testid="md">{children}</div> }));

import { NotesPreview } from "../NotesPreview";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("NotesPreview (ADR 062): a Notes board's live preview", () => {
  it("renders the Markdown at once, then at most every 150 ms while it is typed", () => {
    vi.useFakeTimers();
    const view = render(<NotesPreview markdown={"# Plan\n"} />);
    expect(screen.getByTestId("pp-board-preview").getAttribute("data-pp-keep-focus")).not.toBeNull();
    expect(screen.getByTestId("md").textContent).toBe("# Plan\n");
    view.rerender(<NotesPreview markdown={"# Plan\n- a"} />);
    view.rerender(<NotesPreview markdown={"# Plan\n- ab"} />);
    expect(screen.getByTestId("md").textContent).toBe("# Plan\n");
    act(() => void vi.advanceTimersByTime(200));
    expect(screen.getByTestId("md").textContent).toBe("# Plan\n- ab");
  });
});
