import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type El = { id: string; type: string; x: number; y: number; width: number; height: number; isDeleted?: boolean; text?: string; containerId?: string | null; boundElements?: Array<{ id: string; type: string }> | null; version?: number };
type Props = { excalidrawAPI: (api: unknown) => void; onChange: (elements: El[], appState: Record<string, unknown>, files: Record<string, unknown>) => void; initialData: { elements: El[] }; viewModeEnabled: boolean };
const { state, loadExcalidraw } = vi.hoisted(() => ({ state: { props: null as Props | null, scene: [] as El[], selected: {} as Record<string, boolean>, updates: [] as unknown[], scrolled: [] as unknown[] }, loadExcalidraw: vi.fn() }));
vi.mock("../../../diagram/excalidraw-loader", () => ({ loadExcalidraw }));

import { SketchBoard, type SketchBoardHandle } from "../SketchBoard";

const api = {
  getSceneElements: () => state.scene.filter((e) => !e.isDeleted),
  getSceneElementsIncludingDeleted: () => state.scene,
  getFiles: () => ({}),
  getAppState: () => ({ selectedElementIds: state.selected, scrollX: 0, scrollY: 0, zoom: { value: 1 }, width: 800, height: 600 }),
  updateScene: (u: { elements?: El[] }) => {
    state.updates.push(u);
    if (u.elements) state.scene = u.elements;
  },
  addFiles: () => {},
  scrollToContent: (els: unknown, opts: unknown) => state.scrolled.push({ els, opts }),
};
const fakeModule = {
  Excalidraw: (props: Props) => {
    state.props = props;
    return <div data-testid="excalidraw" />;
  },
  restoreElements: (els: El[]) => els,
  sceneCoordsToViewportCoords: ({ sceneX, sceneY }: { sceneX: number; sceneY: number }) => ({ x: sceneX, y: sceneY }),
};

const rect = (id: string, x = 0): El => ({ id, type: "rectangle", x, y: 0, width: 50, height: 20, version: 1 });
const scene = (...els: El[]) => JSON.stringify({ type: "excalidraw", version: 2, source: "t", elements: els, appState: {}, files: {} });

async function mount(over: Partial<Parameters<typeof SketchBoard>[0]> = {}) {
  const onLocalChange = vi.fn();
  const onSelection = vi.fn();
  const handle = { current: null as SketchBoardHandle | null };
  const props = { path: "board:s", boardId: "b1", scene: scene(rect("a")), editable: true, follow: null, outline: null, fit: false, onLocalChange, onSelection, ...over };
  const view = render(<SketchBoard ref={handle} {...props} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => state.props!.excalidrawAPI(api));
  await act(async () => {
    await Promise.resolve();
  });
  state.scene = state.props!.initialData.elements;
  return { view, props, onLocalChange, onSelection, handle };
}

describe("SketchBoard (ADR 062): the Sketch board's Excalidraw canvas", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    Object.assign(state, { props: null, scene: [], selected: {}, updates: [], scrolled: [] });
    loadExcalidraw.mockResolvedValue(fakeModule);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("loads Excalidraw only when shown, with the board's scene; view-only when not editable", async () => {
    expect(loadExcalidraw).not.toHaveBeenCalled();
    const { view, props } = await mount({ editable: false });
    expect(loadExcalidraw).toHaveBeenCalledTimes(1);
    expect(state.props!.initialData.elements.map((e) => e.id)).toEqual(["a"]);
    expect(state.props!.viewModeEnabled).toBe(true);
    expect(screen.getByTestId("pp-sketch").getAttribute("data-path")).toBe("board:s");
    view.rerender(<SketchBoard {...props} editable />);
    expect(state.props!.viewModeEnabled).toBe(false);
  });

  it("applies a new scene of the board; Excalidraw's own adjustments are not my changes", async () => {
    const { view, props, onLocalChange } = await mount();
    view.rerender(<SketchBoard {...props} scene={scene(rect("a"), rect("b", 60))} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.scene.map((e) => e.id)).toEqual(["a", "b"]);
    // No input from me: a change is Excalidraw's own.
    act(() => state.props!.onChange([{ ...rect("a"), x: 3 }, rect("b", 60)], { selectedElementIds: {} }, {}));
    act(() => void vi.advanceTimersByTime(1000));
    expect(onLocalChange).not.toHaveBeenCalled();
  });

  it("hands over my change once the pointer is up, with what the board was when I started", async () => {
    const { onLocalChange } = await mount();
    const host = screen.getByTestId("pp-sketch");
    fireEvent.pointerDown(host);
    state.scene = [rect("a"), rect("mine", 80)];
    act(() => state.props!.onChange(state.scene, { selectedElementIds: {} }, {}));
    act(() => void vi.advanceTimersByTime(1000));
    expect(onLocalChange).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    act(() => void vi.advanceTimersByTime(1000));
    expect(onLocalChange).toHaveBeenCalledTimes(1);
    const edit = onLocalChange.mock.calls[0]![0] as { path: string; boardId: string; scene: string; base: string };
    expect(edit.path).toBe("board:s");
    expect(edit.boardId).toBe("b1");
    expect(JSON.parse(edit.scene).elements.map((e: El) => e.id)).toEqual(["a", "mine"]);
    expect(JSON.parse(edit.base).elements.map((e: El) => e.id)).toEqual(["a"]);
  });

  it("my pending change is handed over first when another board is shown, as the old board's", async () => {
    const { view, props, onLocalChange, handle } = await mount();
    fireEvent.keyDown(screen.getByTestId("pp-sketch"), { key: "x" });
    state.scene = [rect("a"), rect("mine")];
    act(() => state.props!.onChange(state.scene, { selectedElementIds: {} }, {}));
    expect(handle.current!.pending()).toBe(true);
    view.rerender(<SketchBoard {...props} path="board:t" boardId="b2" scene={scene(rect("z"))} />);
    expect(onLocalChange).toHaveBeenCalledWith(expect.objectContaining({ path: "board:s", boardId: "b1" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.scene.map((e) => e.id)).toEqual(["z"]);
  });

  it("reports what I select (with labels), settled; outlines and follows what the agent points at", async () => {
    const label: El = { id: "a-label", type: "text", x: 0, y: 0, width: 10, height: 10, text: "Email", containerId: "a" };
    const { view, props, onSelection } = await mount({ scene: scene({ ...rect("a"), boundElements: [{ id: "a-label", type: "text" }] }, label, rect("b", 300)) });
    state.selected = { a: true };
    act(() => state.props!.onChange(state.scene, { selectedElementIds: { a: true } }, {}));
    act(() => void vi.advanceTimersByTime(400));
    expect(onSelection).toHaveBeenCalledWith("board:s", [{ id: "a", type: "rectangle", label: "Email" }]);
    view.rerender(<SketchBoard {...props} scene={props.scene} outline={["b"]} follow={["b"]} fit />);
    await act(async () => {
      await Promise.resolve();
    });
    const outline = screen.getByTestId("pp-board-outline");
    expect(outline.hidden).toBe(false);
    expect(state.scrolled.length).toBeGreaterThan(0);
    view.rerender(<SketchBoard {...props} scene={props.scene} outline={null} follow={null} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("pp-board-outline").hidden).toBe(true);
  });
});
