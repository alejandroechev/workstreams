import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import StatusBar from "../StatusBar";
import { shortcutLabel, supportsWsl } from "../../domain/platform";

afterEach(() => {
  cleanup();
});

function commonProps() {
  return {
    tileCount: 0,
    focusedLabel: "",
    fullscreen: false,
    sideBySide: false,
    canEnterSideBySide: false,
    onAddSession: vi.fn(),
    onAddTerminal: vi.fn(),
    onAddWslTerminal: vi.fn(),
    onAddExplorer: vi.fn(),
    onAddSessionMeta: vi.fn(),
    onAddPlan: vi.fn(),
    onAddDiagram: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onToggleSideBySide: vi.fn(),
    onOpenSettings: vi.fn(),
  };
}

function openAddTileMenu() {
  fireEvent.click(screen.getByTestId("add-tile-button"));
}

describe("StatusBar add-tile shortcut labels", () => {
  it("renders the same shortcut label for every visible entry", () => {
    render(<StatusBar {...commonProps()} />);
    openAddTileMenu();

    const expected: Array<[string, string]> = [
      ["session", "C"],
      ["terminal", "T"],
      ["explorer", "R"],
      ["meta", "M"],
      ["plan", "P"],
      ["diagram", "G"],
    ];
    if (supportsWsl()) expected.splice(2, 0, ["wsl", "W"]);

    for (const [key, letter] of expected) {
      expect(screen.getByTestId(`add-tile-item-${key}`).textContent).toContain(
        shortcutLabel(letter),
      );
    }
  });

  it("keeps the menu entries in their original order", () => {
    render(<StatusBar {...commonProps()} />);
    openAddTileMenu();

    const order = ["session", "terminal", "wsl", "explorer", "meta", "plan", "diagram"]
      .filter((key) => key !== "wsl" || supportsWsl());
    const rendered = order.map((key) => screen.getByTestId(`add-tile-item-${key}`));
    const sorted = [...rendered].sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
    expect(sorted).toEqual(rendered);
  });

  it("drops entries with no onSelect handler", () => {
    render(<StatusBar {...commonProps()} onAddDiagram={undefined} />);
    openAddTileMenu();
    expect(screen.queryByTestId("add-tile-item-diagram")).toBeNull();
  });

  it("hides WSL when the platform does not support it", () => {
    render(<StatusBar {...commonProps()} />);
    openAddTileMenu();
    if (supportsWsl()) {
      expect(screen.getByTestId("add-tile-item-wsl")).toBeTruthy();
    } else {
      expect(screen.queryByTestId("add-tile-item-wsl")).toBeNull();
    }
  });
});
