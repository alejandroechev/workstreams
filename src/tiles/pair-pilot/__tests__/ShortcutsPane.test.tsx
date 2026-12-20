import { describe, it, expect, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ShortcutsPane } from "../ShortcutsPane";
import { defaultKeymap, rebind } from "../../../domain/pair-pilot/shortcuts";

afterEach(cleanup);

const row = (id: string) => screen.getByTestId(`pp-shortcut-${id}`);
const keyOf = (id: string) => row(id).querySelector('[data-testid="pp-shortcut-key"]')!.textContent;

describe("ShortcutsPane", () => {
  it("lists every action with its key, grouped", () => {
    render(<ShortcutsPane keymap={defaultKeymap(true)} mac onChange={vi.fn()} />);
    expect(keyOf("followFile")).toBe("⇧⌥F");
    expect(keyOf("openFile")).toBe("⌘P");
    expect(row("openFile").textContent).toContain("Open the file explorer");
    expect(keyOf("playPause")).toBe("⌥Space");
    expect(screen.getAllByTestId("pp-shortcut-group").map((g) => g.textContent)).toEqual(["Player", "Editor", "Panes", "Ask"]);
  });

  it("Change, then a key press, rebinds; the action that had that key is unbound", () => {
    const onChange = vi.fn();
    render(<ShortcutsPane keymap={defaultKeymap(true)} mac onChange={onChange} />);
    const change = row("mute").querySelector('[data-testid="pp-shortcut-change"]') as HTMLButtonElement;
    fireEvent.click(change);
    expect(keyOf("mute")).toBe("Press a key…");
    // A lone modifier waits for the key.
    fireEvent.keyDown(change, { code: "AltLeft", altKey: true });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(change, { code: "KeyF", altKey: true, shiftKey: true });
    const next = onChange.mock.calls[0]![0];
    expect(next.mute).toEqual({ code: "KeyF", alt: true, shift: true });
    expect(next.followFile).toBeNull();
  });

  it("Esc cancels a change; an unbound action shows a dash; Reset all goes back to the defaults", () => {
    const onChange = vi.fn();
    render(<ShortcutsPane keymap={rebind(defaultKeymap(true), "marks", null)} mac onChange={onChange} />);
    expect(keyOf("marks")).toBe("—");
    const change = row("mute").querySelector('[data-testid="pp-shortcut-change"]') as HTMLButtonElement;
    fireEvent.click(change);
    fireEvent.keyDown(change, { code: "Escape" });
    expect(keyOf("mute")).toBe("⇧⌥V");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pp-shortcuts-reset"));
    expect(onChange).toHaveBeenCalledWith(defaultKeymap(true));
  });

  it("marks the row being recorded so the tile's own keys stay out of the way", () => {
    render(<ShortcutsPane keymap={defaultKeymap(true)} mac onChange={vi.fn()} />);
    fireEvent.click(row("live").querySelector('[data-testid="pp-shortcut-change"]')!);
    expect(row("live").getAttribute("data-pp-recording")).toBe("true");
  });
});
