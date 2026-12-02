import { StrictMode, useEffect, useState, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendProvider } from "../../backend/context";
import { MemoryBackend } from "../../backend/memory-backend";
import type { DiagramScene, SceneElement } from "../../diagram/scene";

const sceneOf = (s: DiagramScene | (() => DiagramScene)): DiagramScene => (typeof s === "function" ? s() : s);

const { listeners, mermaidToScene, paletteElements, invokeMock, saveMock, clipboardText } = vi.hoisted(() => ({
  listeners: [] as Array<(e: { payload: unknown }) => void>,
  mermaidToScene: vi.fn(),
  paletteElements: vi.fn(),
  invokeMock: vi.fn(async () => ({ hash_hex: "h" })),
  saveMock: vi.fn(async () => null as string | null),
  clipboardText: { value: "" },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, cb: (e: { payload: unknown }) => void) => {
    listeners.push(cb);
    return () => { listeners.splice(listeners.indexOf(cb), 1); };
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveMock }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeImage: vi.fn() }));
vi.mock("../../domain/clipboard", () => ({ writeTextToClipboard: vi.fn(async (t: string) => { clipboardText.value = t; }) }));
vi.mock("../../diagram/excalidraw-loader", () => ({
  loadExcalidraw: async () => ({
    CaptureUpdateAction: { IMMEDIATELY: "IMMEDIATELY", NEVER: "NEVER" },
    exportToSvg: async () => ({ outerHTML: "<svg/>" }),
    exportToBlob: async () => new Blob(["png"]),
  }),
  mermaidToScene,
  paletteElements,
}));

/** A stand-in Excalidraw: holds elements and exposes the imperative API the tile uses. */
interface FakeApi {
  /** A debounced snapshot not saved yet; flushed on unmount like the real canvas. */
  pending: DiagramScene | null;
  elements: SceneElement[];
  selected: Record<string, boolean>;
  files: Record<string, unknown>;
  getSceneElements(): SceneElement[];
  getSceneElementsIncludingDeleted(): SceneElement[];
  getFiles(): Record<string, unknown>;
  getAppState(): Record<string, unknown>;
  updateScene: ReturnType<typeof vi.fn>;
  addFiles: ReturnType<typeof vi.fn>;
}
/** When set, a canvas mounts (reading its scene) but hands over its API only on `release()`. */
const hold = { on: false, release: [] as Array<() => void> };
/** How many saves a canvas left to its unmount (r3-f1: none should be). */
const flushedOnUnmount = { count: 0 };
const canvases: Array<{ props: ComponentProps<typeof import("../../diagram/DiagramCanvas").DiagramCanvas>; api: FakeApi }> = [];
vi.mock("../../diagram/DiagramCanvas", () => ({
  DiagramCanvas: (props: ComponentProps<typeof import("../../diagram/DiagramCanvas").DiagramCanvas>) => {
    // Read once at mount, like Excalidraw's initialData.
    const [initial] = useState(() => sceneOf(props.initialScene));
    useEffect(() => {
      const api: FakeApi = {
        elements: [...(initial.elements as SceneElement[])],
        selected: Object.fromEntries((props.initialSelection ?? []).map((id) => [id, true])),
        getSceneElements() { return this.elements.filter((e) => !e.isDeleted); },
        getSceneElementsIncludingDeleted() { return this.elements; },
        files: {},
        pending: null,
        getFiles() { return this.files; },
        getAppState() { return { selectedElementIds: this.selected, scrollX: 0, scrollY: 0, width: 800, height: 600, zoom: { value: 1 } }; },
        updateScene: vi.fn(),
        addFiles: vi.fn((list: Array<{ id: string }>) => { for (const f of list) api.files[f.id] = f; }),
      };
      api.updateScene.mockImplementation((scene: { elements?: SceneElement[]; appState?: { selectedElementIds?: Record<string, boolean> } }) => {
        if (scene.elements) api.elements = scene.elements;
        if (scene.appState?.selectedElementIds) api.selected = scene.appState.selectedElementIds;
      });
      canvases.push({ props, api });
      props.onControls?.({
        discard: () => { api.pending = null; },
        flush: () => { if (api.pending) { const p = api.pending; api.pending = null; props.onSceneChange(p); } },
      });
      if (hold.on) hold.release.push(() => props.onApi?.(api as never));
      else props.onApi?.(api as never);
      return () => {
        if (api.pending) { flushedOnUnmount.count++; props.onSceneChange(api.pending); }
        props.onControls?.(null);
        props.onApi?.(null);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="fake-canvas" data-key={props.registryKey} data-count={sceneOf(props.initialScene).elements.length} />;
  },
}));

import DiagramTile from "../DiagramTile";

const rect = (id: string, x = 0): SceneElement => ({ id, type: "rectangle", x, y: 0, width: 100, height: 50 });
const lastCanvas = () => canvases[canvases.length - 1];

async function renderTile(backend: MemoryBackend, tileId = "t1", strict = false) {
  const onConfigChange = vi.fn();
  const tree = (
    <BackendProvider backend={backend}>
      <DiagramTile tileId={tileId} workstreamDir="/ws" configJson="{}" onConfigChange={onConfigChange} />
    </BackendProvider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  await screen.findAllByTestId("diagram-board-tab");
  await waitFor(() => expect(lastCanvas()).toBeTruthy());
  return { onConfigChange };
}

describe("DiagramTile", () => {
  beforeEach(() => {
    canvases.length = 0;
    listeners.length = 0;
    hold.on = false;
    hold.release.length = 0;
    mermaidToScene.mockReset();
    paletteElements.mockReset();
    invokeMock.mockClear();
    saveMock.mockReset();
  });
  afterEach(() => cleanup());

  it("starts a new tile with exactly one board, even when effects run twice", async () => {
    const backend = new MemoryBackend();
    await renderTile(backend, "t1", true);
    expect((await backend.diagramListBoards("t1")).map((b) => b.name)).toEqual(["Board 1"]);
    expect(screen.getAllByTestId("diagram-board-tab")).toHaveLength(1);
  });

  it("saves the drawing, and keeps each board's own scene through add, rename, switch and delete", async () => {
    const backend = new MemoryBackend();
    const { onConfigChange } = await renderTile(backend);
    const [first] = await backend.diagramListBoards("t1");
    act(() => lastCanvas().props.onSceneChange({ elements: [rect("a")], files: {} }));
    await waitFor(async () => expect(JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json).elements).toHaveLength(1));

    fireEvent.click(screen.getByTestId("diagram-board-add"));
    await waitFor(() => expect(screen.getAllByTestId("diagram-board-tab")).toHaveLength(2));
    await waitFor(() => expect(sceneOf(lastCanvas().props.initialScene).elements).toHaveLength(0));
    expect(onConfigChange).toHaveBeenLastCalledWith(expect.stringContaining('"activeBoardId"'));
    fireEvent.doubleClick(screen.getAllByTestId("diagram-board-tab")[1]);
    fireEvent.change(screen.getByTestId("diagram-board-rename"), { target: { value: "Sequence" } });
    fireEvent.keyDown(screen.getByTestId("diagram-board-rename"), { key: "Enter" });
    await waitFor(async () => expect((await backend.diagramListBoards("t1")).map((b) => b.name)).toEqual(["Board 1", "Sequence"]));

    fireEvent.click(screen.getAllByTestId("diagram-board-tab")[0]);
    await waitFor(() => expect(lastCanvas().props.registryKey).toBe(`t1:${first.id}`));
    expect(sceneOf(lastCanvas().props.initialScene).elements.map((e) => e.id)).toEqual(["a"]);

    fireEvent.click(screen.getAllByTestId("diagram-board-tab")[1]);
    fireEvent.click(await screen.findByTestId("diagram-board-delete"));
    fireEvent.click(screen.getByTestId("diagram-board-delete-confirm"));
    await waitFor(() => expect(screen.getAllByTestId("diagram-board-tab")).toHaveLength(1));
    expect(await backend.diagramListBoards("t1")).toHaveLength(1);
    // The last board cannot be deleted.
    expect(screen.queryByTestId("diagram-board-delete")).toBeNull();
  });

  it("draws an agent's queued Mermaid beside the user's shapes and resolves it; bad Mermaid is marked failed", async () => {
    const backend = new MemoryBackend();
    const board = await backend.diagramCreateBoard("t1", "Ideas");
    await backend.diagramSaveScene(board.id, JSON.stringify({ elements: [rect("mine", 0)], files: {} }));
    await renderTile(backend);
    mermaidToScene.mockImplementation(async (text: string) => {
      if (text === "bad") throw new Error("Parse error on line 1");
      return { elements: [rect("new", -500)], files: {} } satisfies DiagramScene;
    });
    backend.queueDiagramAddition(board.id, "flowchart LR\nA-->B");
    backend.queueDiagramAddition(board.id, "bad");
    act(() => listeners.forEach((l) => l({ payload: { entity: "diagram", id: board.id } })));
    await waitFor(async () => expect((await backend.diagramAdditions(board.id)).map((a) => a.status)).toEqual(["failed"]));
    const api = lastCanvas().api;
    expect(api.elements.map((e) => e.id)).toEqual(["mine", "new"]);
    expect(api.elements[0]).toEqual(rect("mine", 0));
    expect(api.elements[1].x).toBeGreaterThan(100);
    expect(JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json).elements.map((e: SceneElement) => e.id)).toEqual(["mine", "new"]);
  });

  it("keeps an addition pending when its scene could not be saved", async () => {
    const backend = new MemoryBackend();
    const board = await backend.diagramCreateBoard("t1", "Ideas");
    await renderTile(backend);
    mermaidToScene.mockResolvedValue({ elements: [rect("new")], files: {} });
    const save = vi.spyOn(backend, "diagramSaveScene").mockRejectedValue(new Error("disk full"));
    backend.queueDiagramAddition(board.id, "flowchart LR\nA-->B");
    act(() => listeners.forEach((l) => l({ payload: { entity: "diagram", id: board.id } })));
    expect((await screen.findByTestId("diagram-notice")).textContent).toContain("disk full");
    expect((await backend.diagramAdditions(board.id)).map((a) => a.status)).toEqual(["pending"]);
    save.mockRestore();
  });

  it("applies an addition once even when its first save failed and it is retried", async () => {
    const backend = new MemoryBackend();
    const board = await backend.diagramCreateBoard("t1", "Ideas");
    await renderTile(backend);
    mermaidToScene.mockImplementation(async () => ({ elements: [rect(`new-${Math.random()}`)], files: {} }));
    const save = vi.spyOn(backend, "diagramSaveScene").mockRejectedValueOnce(new Error("disk full"));
    backend.queueDiagramAddition(board.id, "flowchart LR\nA-->B");
    act(() => listeners.forEach((l) => l({ payload: { entity: "diagram", id: board.id } })));
    await screen.findByTestId("diagram-notice");
    act(() => listeners.forEach((l) => l({ payload: { entity: "diagram", id: board.id } })));
    await waitFor(async () => expect(await backend.diagramAdditions(board.id)).toEqual([]));
    expect(lastCanvas().api.elements).toHaveLength(1);
    expect(JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json).elements).toHaveLength(1);
    save.mockRestore();
  });

  it("waits for a board's canvas when the board opens while an addition is converting", async () => {
    const backend = new MemoryBackend();
    await backend.diagramCreateBoard("t1", "Shown");
    const other = await backend.diagramCreateBoard("t1", "Other");
    await backend.diagramSaveScene(other.id, JSON.stringify({ elements: [rect("user")], files: {} }));
    let finish!: (s: DiagramScene) => void;
    mermaidToScene.mockReturnValue(new Promise<DiagramScene>((r) => { finish = r; }));
    backend.queueDiagramAddition(other.id, "flowchart LR\nA-->B");
    await renderTile(backend);
    await waitFor(() => expect(mermaidToScene).toHaveBeenCalled());
    // The board opens mid-conversion; its canvas captures the scene as it is and is still loading.
    hold.on = true;
    fireEvent.click(screen.getAllByTestId("diagram-board-tab")[1]);
    await waitFor(() => expect(lastCanvas().props.registryKey).toBe(`t1:${other.id}`));
    await act(async () => { finish({ elements: [rect("agent", 0)], files: {} }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(await backend.diagramAdditions(other.id)).toHaveLength(1);
    hold.on = false;
    act(() => hold.release.splice(0).forEach((f) => f()));
    await waitFor(async () => expect(await backend.diagramAdditions(other.id)).toEqual([]));
    const api = lastCanvas().api;
    expect(lastCanvas().props.registryKey).toBe(`t1:${other.id}`);
    expect(api.elements.map((e) => e.id)).toEqual(["user", "agent"]);
    // The user's next edit keeps the addition.
    act(() => lastCanvas().props.onSceneChange({ elements: [...api.elements, rect("edit", 900)], files: {} }));
    await waitFor(async () => expect(JSON.parse((await backend.diagramListBoards("t1"))[1].scene_json).elements.map((e: SceneElement) => e.id)).toEqual(["user", "agent", "edit"]));
  });

  it("drops an addition's work when the tile closes mid-conversion, and the reopened tile applies it once", async () => {
    const backend = new MemoryBackend();
    await backend.diagramCreateBoard("t1", "Shown");
    const hidden = await backend.diagramCreateBoard("t1", "Hidden");
    let finish!: (s: DiagramScene) => void;
    mermaidToScene.mockReturnValueOnce(new Promise<DiagramScene>((r) => { finish = r; }));
    backend.queueDiagramAddition(hidden.id, "flowchart LR\nA-->B");
    await renderTile(backend);
    await waitFor(() => expect(mermaidToScene).toHaveBeenCalledTimes(1));
    cleanup();
    await backend.diagramSaveScene(hidden.id, JSON.stringify({ elements: [rect("new-user-edit")], files: {} }));
    await act(async () => { finish({ elements: [rect("stale")], files: {} }); });
    expect(JSON.parse((await backend.diagramListBoards("t1"))[1].scene_json).elements.map((e: SceneElement) => e.id)).toEqual(["new-user-edit"]);
    expect(await backend.diagramAdditions(hidden.id)).toHaveLength(1);

    mermaidToScene.mockResolvedValue({ elements: [rect("agent")], files: {} });
    await renderTile(backend);
    await waitFor(async () => expect(await backend.diagramAdditions(hidden.id)).toEqual([]));
    expect(JSON.parse((await backend.diagramListBoards("t1"))[1].scene_json).elements.map((e: SceneElement) => e.id)).toEqual(["new-user-edit", "agent"]);
  });

  it("keeps the actions menu out of the scrolling board tabs", async () => {
    await renderTile(new MemoryBackend());
    const tabs = screen.getByTestId("diagram-board-tabs");
    expect(tabs.style.overflowX).toBe("auto");
    expect(tabs.contains(screen.getByTestId("diagram-menu"))).toBe(false);
    expect(screen.getByTestId("diagram-menu").closest('[style*="overflow"]')).toBeNull();
  });

  it("adds a queued addition for a board that is not on screen into its stored scene", async () => {
    const backend = new MemoryBackend();
    await backend.diagramCreateBoard("t1", "Shown");
    const hidden = await backend.diagramCreateBoard("t1", "Hidden");
    await backend.diagramSaveScene(hidden.id, JSON.stringify({ elements: [rect("old")], files: {} }));
    mermaidToScene.mockResolvedValue({ elements: [rect("added")], files: {} });
    backend.queueDiagramAddition(hidden.id, "flowchart LR\nA-->B");
    await renderTile(backend);
    await waitFor(async () => expect(await backend.diagramAdditions(hidden.id)).toEqual([]));
    const stored = JSON.parse((await backend.diagramListBoards("t1"))[1].scene_json);
    expect(stored.elements.map((e: SceneElement) => e.id)).toEqual(["old", "added"]);
  });

  it("shows a Mermaid parse error and changes nothing; a valid import lands on the canvas", async () => {
    const backend = new MemoryBackend();
    await renderTile(backend);
    mermaidToScene.mockRejectedValueOnce(new Error("Parse error on line 2"));
    fireEvent.click(screen.getByTestId("diagram-mermaid-open"));
    fireEvent.change(screen.getByTestId("diagram-mermaid-input"), { target: { value: "flowchart LR\n A[[[" } });
    fireEvent.click(screen.getByTestId("diagram-mermaid-import"));
    expect((await screen.findByTestId("diagram-mermaid-error")).textContent).toContain("Parse error on line 2");
    expect(lastCanvas().api.updateScene).not.toHaveBeenCalled();

    mermaidToScene.mockResolvedValueOnce({ elements: [rect("m")], files: {} });
    fireEvent.click(screen.getByTestId("diagram-mermaid-import"));
    await waitFor(() => expect(screen.queryByTestId("diagram-mermaid-dialog")).toBeNull());
    expect(lastCanvas().api.elements.map((e) => e.id)).toEqual(["m"]);
  });

  it("places palette shapes at the middle of the view", async () => {
    const backend = new MemoryBackend();
    await renderTile(backend);
    paletteElements.mockResolvedValue([rect("p", 0)]);
    fireEvent.click(screen.getByTestId("diagram-palette-toggle"));
    expect(screen.getAllByTestId("diagram-palette-group").map((g) => g.getAttribute("data-kind"))).toEqual(["Flow", "Sequence", "Class", "State"]);
    fireEvent.click(screen.getByText("Class box"));
    await waitFor(() => expect(lastCanvas().api.elements).toHaveLength(1));
    expect(lastCanvas().api.elements[0]).toMatchObject({ x: 350, y: 275 });
  });

  it("saves to a file through the system dialog, suggesting the workstream folder", async () => {
    const backend = new MemoryBackend();
    await renderTile(backend);
    lastCanvas().api.elements = [rect("a")];
    saveMock.mockResolvedValueOnce("/Users/me/Desktop/Board 1");
    fireEvent.mouseDown(screen.getByTestId("diagram-menu"));
    fireEvent.click(screen.getByTestId("diagram-menu"));
    fireEvent.click(screen.getByTestId("diagram-save-file"));
    await screen.findByText("Saved /Users/me/Desktop/Board 1.excalidraw");
    expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: expect.stringMatching(/ws[\\/]Board 1\.excalidraw$/) }));
    const [, args] = (invokeMock.mock.calls as unknown as Array<[string, { args: { path: string; content: string } }]>).find(([cmd]) => cmd === "write_text_file")!;
    expect(args.args.path).toBe("/Users/me/Desktop/Board 1.excalidraw");
    expect(JSON.parse(args.args.content)).toMatchObject({ type: "excalidraw", elements: [{ id: "a" }] });

    // Cancelling the dialog writes nothing.
    invokeMock.mockClear();
    fireEvent.click(screen.getByTestId("diagram-menu"));
    fireEvent.click(screen.getByTestId("diagram-export-svg"));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
    expect(invokeMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("diagram-menu"));
    fireEvent.click(screen.getByTestId("diagram-copy-excalidraw"));
    await waitFor(() => expect(JSON.parse(clipboardText.value).type).toBe("excalidraw/clipboard"));
  });
  describe("Prompt image (ADR 048)", () => {
    type Log = Array<{ cmd: string; args: Record<string, unknown> }>;
    const log = () => ((window as unknown as { __WS_INVOKE_LOG__?: Log }).__WS_INVOKE_LOG__ ??= []);
    const spawns = () => log().filter((e) => e.cmd === "diagram_image_start");
    const announce = (boardId: string) => act(() => listeners.forEach((l) => l({ payload: { entity: "diagram", id: boardId } })));
    const image = { dataURL: "data:image/png;base64,AA==", width: 1024, height: 683 };
    const placeholders = () => lastCanvas().api.elements.filter((e) => (e.customData as { promptImagePending?: string } | undefined)?.promptImagePending);
    beforeEach(() => { delete (window as unknown as { __WS_INVOKE_LOG__?: unknown }).__WS_INVOKE_LOG__; });

    async function promptFor(text: string, shape = "square") {
      fireEvent.click(screen.getByTestId("diagram-prompt-image-open"));
      fireEvent.change(screen.getByTestId("prompt-image-input"), { target: { value: text } });
      fireEvent.click(screen.getAllByTestId("prompt-image-shape").find((b) => b.getAttribute("data-shape") === shape)!);
      fireEvent.click(screen.getByTestId("prompt-image-generate"));
      await waitFor(() => expect(spawns().length).toBeGreaterThan(0));
    }

    it("generates in the background with a placeholder at the view's centre, then swaps in the image, selected and saved", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      lastCanvas().api.elements = [rect("mine", 0)];
      await promptFor("a red fox, flat icon", "landscape");
      expect(screen.queryByTestId("prompt-image-dialog")).toBeNull();
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      const [ph] = placeholders();
      expect(ph.x + ph.width / 2).toBeCloseTo(400);
      expect(ph.y + ph.height / 2).toBeCloseTo(300);
      expect(ph.width / ph.height).toBeCloseTo(1.5);
      const overlay = await screen.findByTestId("prompt-image-placeholder");
      expect(overlay.getAttribute("data-state")).toBe("running");
      expect(screen.getByTestId("prompt-image-status").textContent).toMatch(/^Generating… 0:0\d$/);
      expect(overlay.style.left).toBe(`${ph.x}px`);

      const [g] = await backend.diagramAdditions(board.id);
      await backend.finishDiagramImage(g.id, { image, sentPrompt: "a red fox, flat icon." });
      announce(board.id);
      await waitFor(async () => expect(await backend.diagramAdditions(board.id)).toEqual([]));
      const api = lastCanvas().api;
      expect(api.elements.map((e) => e.type)).toEqual(["rectangle", "image"]);
      const img = api.elements[1];
      expect(img).toMatchObject({ width: 512, height: 341.5 });
      expect(img.customData).toMatchObject({ promptImage: { prompt: "a red fox, flat icon", sentPrompt: "a red fox, flat icon.", shape: "landscape" } });
      expect(api.selected).toEqual({ [img.id]: true });
      expect(api.addFiles).toHaveBeenCalledWith([expect.objectContaining({ dataURL: image.dataURL, mimeType: "image/png" })]);
      const stored = JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json);
      expect(stored.elements.map((e: SceneElement) => e.type)).toEqual(["rectangle", "image"]);
      expect(Object.values(stored.files)).toEqual([expect.objectContaining({ dataURL: image.dataURL })]);
      await waitFor(() => expect(screen.queryByTestId("prompt-image-placeholder")).toBeNull());
    });

    it("refuses a fourth while three run, and Cancel kills the run and removes its placeholder", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      for (const p of ["one", "two", "three"]) await promptFor(p);
      await waitFor(() => expect(placeholders()).toHaveLength(3));
      fireEvent.click(screen.getByTestId("diagram-prompt-image-open"));
      fireEvent.change(screen.getByTestId("prompt-image-input"), { target: { value: "four" } });
      fireEvent.click(screen.getByTestId("prompt-image-generate"));
      expect((await screen.findByTestId("diagram-notice")).textContent).toContain("3 images are already generating");
      expect(spawns()).toHaveLength(3);
      const second = (await backend.diagramAdditions(board.id))[1];
      const card = screen.getAllByTestId("prompt-image-placeholder").find((el) => el.getAttribute("data-addition-id") === second.id)!;
      fireEvent.click(card.querySelector('[data-testid="prompt-image-cancel"]')!);
      await waitFor(() => expect(placeholders()).toHaveLength(2));
      expect(log().filter((e) => e.cmd === "diagram_image_kill")).toEqual([{ cmd: "diagram_image_kill", args: { additionId: second.id, pid: spawns()[1].args.pid } }]);
      expect((await backend.diagramAdditions(board.id)).map((a) => a.id)).not.toContain(second.id);
    });

    it("shows a failure in red with Retry (same prompt and shape) and Dismiss (the board as before)", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      lastCanvas().api.elements = [rect("mine", 0)];
      await promptFor("a lighthouse", "portrait");
      await promptFor("a boat");
      await waitFor(() => expect(placeholders()).toHaveLength(2));
      const [a, b] = await backend.diagramAdditions(board.id);
      await backend.finishDiagramImage(a.id, { fail: "error", message: "The run ended with exit code 1" });
      await backend.finishDiagramImage(b.id, { fail: "not_available" });
      announce(board.id);
      await waitFor(() => expect(screen.getAllByTestId("prompt-image-placeholder").map((el) => el.getAttribute("data-state"))).toEqual(["failed", "failed"]));
      expect(screen.getAllByTestId("prompt-image-error").map((el) => el.textContent)).toEqual(["The run ended with exit code 1", expect.stringContaining("plan or organisation policy")]);

      fireEvent.click(screen.getAllByTestId("prompt-image-retry")[0]);
      await waitFor(() => expect(spawns()).toHaveLength(3));
      const again = spawns()[2].args.args as string[];
      expect(again[again.indexOf("-p") + 1]).toContain("<<<PROMPT\na lighthouse\nPROMPT>>>");
      expect(again[again.indexOf("-p") + 1]).toContain("portrait");
      await waitFor(() => expect(screen.getAllByTestId("prompt-image-placeholder")[0].getAttribute("data-state")).toBe("running"));

      fireEvent.click(screen.getByTestId("prompt-image-dismiss"));
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      await backend.finishDiagramImage(a.id, { image });
      announce(board.id);
      await waitFor(async () => expect(await backend.diagramAdditions(board.id)).toEqual([]));
      expect(lastCanvas().api.elements.map((e) => e.type)).toEqual(["rectangle", "image"]);
    });

    it("puts an image that arrives for a board not on screen into its stored scene, selected when it opens", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [ideas] = await backend.diagramListBoards("t1");
      await promptFor("a red fox");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      fireEvent.click(screen.getByTestId("diagram-board-add"));
      await waitFor(() => expect(screen.getAllByTestId("diagram-board-tab")).toHaveLength(2));
      await waitFor(() => expect(lastCanvas().props.registryKey).not.toBe(`t1:${ideas.id}`));
      const [g] = await backend.diagramAdditions(ideas.id);
      await backend.finishDiagramImage(g.id, { image });
      announce(ideas.id);
      await waitFor(async () => expect(await backend.diagramAdditions(ideas.id)).toEqual([]));
      const stored = JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json);
      expect(stored.elements.map((e: SceneElement) => e.type)).toEqual(["image"]);
      expect(lastCanvas().api.elements).toEqual([]);
      fireEvent.click(screen.getAllByTestId("diagram-board-tab")[0]);
      await waitFor(() => expect(lastCanvas().props.registryKey).toBe(`t1:${ideas.id}`));
      await waitFor(() => expect(lastCanvas().api.selected).toEqual({ [stored.elements[0].id]: true }));
    });

    it("offers the one selected image as a reference; the run edits it and the result sits right of the untouched original", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      const api = lastCanvas().api;
      const original = { id: "pic", type: "image", x: 10, y: 20, width: 200, height: 100, fileId: "f1" } as SceneElement;
      api.elements = [original, { ...original, id: "pic2", x: 900, fileId: "f2" }];
      api.files = { f1: { id: "f1", dataURL: "data:image/png;base64,REF=" }, f2: { id: "f2", dataURL: "data:image/png;base64,TWO=" } };
      const open = () => fireEvent.click(screen.getByTestId("diagram-prompt-image-open"));
      for (const selection of [{}, { pic: true, pic2: true }] as Array<Record<string, boolean>>) {
        api.selected = selection;
        open();
        expect(screen.queryByTestId("prompt-image-reference")).toBeNull();
        fireEvent.click(screen.getByTestId("prompt-image-dialog-cancel"));
      }
      api.selected = { pic: true };
      open();
      fireEvent.click(screen.getByTestId("prompt-image-reference"));
      fireEvent.change(screen.getByTestId("prompt-image-input"), { target: { value: "make the background darker" } });
      fireEvent.click(screen.getByTestId("prompt-image-generate"));
      await waitFor(() => expect(spawns()).toHaveLength(1));
      expect(spawns()[0].args.reference).toBe("data:image/png;base64,REF=");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      expect(placeholders()[0]).toMatchObject({ x: 250, y: 20 });
      const [g] = await backend.diagramAdditions(board.id);
      expect(g.kind === "prompt_image" && g.payload.reference).toEqual({ elementId: "pic", dataURL: "data:image/png;base64,REF=" });
      await backend.finishDiagramImage(g.id, { image: { dataURL: "data:image/png;base64,NEW=", width: 512, height: 512 } });
      announce(board.id);
      await waitFor(async () => expect(await backend.diagramAdditions(board.id)).toEqual([]));
      const now = lastCanvas().api.elements;
      expect(now.find((e) => e.id === "pic")).toEqual(original);
      const made = now.find((e) => (e.customData as { wsAdditionId?: string } | undefined)?.wsAdditionId === g.id)!;
      expect(made.x).toBeGreaterThan(original.x + original.width);
      expect(made.y).toBe(20);
      expect(lastCanvas().api.files.f1).toEqual({ id: "f1", dataURL: "data:image/png;base64,REF=" });
    });

    it("shows a generated image's prompt with Copy prompt and Regenerate (pre-filled)", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      await promptFor("a red fox, flat icon", "landscape");
      const [g] = await backend.diagramAdditions(board.id);
      await backend.finishDiagramImage(g.id, { image });
      announce(board.id);
      expect((await screen.findByTestId("prompt-image-strip-text")).textContent).toBe("Prompt image: a red fox, flat icon");
      fireEvent.click(screen.getByTestId("prompt-image-copy"));
      await waitFor(() => expect(clipboardText.value).toBe("a red fox, flat icon"));
      fireEvent.click(screen.getByTestId("prompt-image-regenerate"));
      expect((screen.getByTestId("prompt-image-input") as HTMLTextAreaElement).value).toBe("a red fox, flat icon");
      expect(screen.getAllByTestId("prompt-image-shape").find((b) => b.getAttribute("aria-pressed") === "true")?.getAttribute("data-shape")).toBe("landscape");
      expect(screen.getByTestId("prompt-image-reference")).toBeTruthy();
      expect(screen.queryByTestId("prompt-image-strip")).toBeNull();
    });

    it("r1-f1: an image applied just before a board switch survives the canvas's stale pending save", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [ideas] = await backend.diagramListBoards("t1");
      await promptFor("a red fox");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      const api = lastCanvas().api;
      // The user draws; the debounced snapshot (without the image) is still pending.
      api.elements = [...api.elements, rect("drawn", -900)];
      api.pending = { elements: api.elements, files: {} };
      const [g] = await backend.diagramAdditions(ideas.id);
      await backend.finishDiagramImage(g.id, { image });
      announce(ideas.id);
      await waitFor(async () => expect(await backend.diagramAdditions(ideas.id)).toEqual([]));
      expect(api.pending).toBeNull();
      fireEvent.click(screen.getByTestId("diagram-board-add"));
      await waitFor(() => expect(lastCanvas().props.registryKey).not.toBe(`t1:${ideas.id}`));
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      const stored = JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json);
      expect(stored.elements.map((e: SceneElement) => e.type)).toEqual(["rectangle", "image"]);
      expect(stored.elements[0].id).toBe("drawn");
    });

    it("r1-f2: a Cancel clicked before the image is placed wins, even when placement was already queued", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      await promptFor("a red fox");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      // Keep the tile busy converting an agent's Mermaid.
      let release!: (s: DiagramScene) => void;
      mermaidToScene.mockReturnValueOnce(new Promise<DiagramScene>((r) => { release = r; }));
      backend.queueDiagramAddition(board.id, "flowchart LR\nA-->B");
      announce(board.id);
      await waitFor(() => expect(mermaidToScene).toHaveBeenCalled());
      const [g] = (await backend.diagramAdditions(board.id)).filter((a) => a.kind === "prompt_image");
      await backend.finishDiagramImage(g.id, { image });
      announce(board.id);
      fireEvent.click(screen.getByTestId("prompt-image-cancel"));
      // The intent shows at once: no second Cancel.
      expect(screen.queryByTestId("prompt-image-cancel")).toBeNull();
      expect(screen.getByTestId("prompt-image-status").textContent).toContain("Cancelling");
      await act(async () => { release({ elements: [rect("m")], files: {} }); });
      await waitFor(async () => expect((await backend.diagramAdditions(board.id)).map((a) => a.id)).not.toContain(g.id));
      await waitFor(() => expect(placeholders()).toHaveLength(0));
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(lastCanvas().api.elements.filter((e) => e.type === "image")).toEqual([]);
    });

    it("r1-f3: switching boards closes the Prompt image dialog, so it can't send one board's reference to another", async () => {
      const backend = new MemoryBackend();
      await backend.diagramCreateBoard("t1", "A");
      await backend.diagramCreateBoard("t1", "B");
      await renderTile(backend);
      fireEvent.click(screen.getByTestId("diagram-prompt-image-open"));
      expect(screen.getByTestId("prompt-image-dialog")).toBeTruthy();
      fireEvent.click(screen.getAllByTestId("diagram-board-tab")[1]);
      expect(screen.queryByTestId("prompt-image-dialog")).toBeNull();
    });

    it("r1-f4: deleting a board with three running frees the slots for another board's queued request", async () => {
      const backend = new MemoryBackend();
      await backend.diagramCreateBoard("t1", "A");
      const other = await backend.diagramCreateBoard("t1", "B");
      await renderTile(backend);
      for (const p of ["1", "2", "3"]) await promptFor(p);
      await waitFor(() => expect(spawns()).toHaveLength(3));
      backend.queueDiagramPromptImage(other.id, "a lighthouse", "portrait");
      announce(other.id);
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(spawns()).toHaveLength(3);
      fireEvent.click(screen.getByTestId("diagram-board-delete"));
      fireEvent.click(screen.getByTestId("diagram-board-delete-confirm"));
      await waitFor(() => expect(spawns()).toHaveLength(4));
      expect(log().filter((e) => e.cmd === "diagram_image_kill")).toHaveLength(3);
      expect((await backend.diagramAdditions(other.id)).map((a) => a.status)).toEqual(["running"]);
    });

    it("r2-f1: a reopened tile waits for the closed one's save before it applies an image, so the image survives", async () => {
      const backend = new MemoryBackend();
      const board = await backend.diagramCreateBoard("t1", "Ideas");
      await renderTile(backend);
      // The user drew; the tile closes with that save still pending, and the write is slow.
      lastCanvas().api.pending = { elements: [rect("drawn", -900)], files: {} };
      const realSave = backend.diagramSaveScene.bind(backend);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      vi.spyOn(backend, "diagramSaveScene").mockImplementationOnce(async (id: string, json: string) => { await held; return realSave(id, json); });
      cleanup();
      await backend.queueDiagramImage(board.id, { dataURL: "data:image/png;base64,AA==", width: 20, height: 10 }, "a.png");
      render(<BackendProvider backend={backend}><DiagramTile tileId="t1" workstreamDir="/ws" configJson="{}" onConfigChange={vi.fn()} /></BackendProvider>);
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      release();
      await waitFor(async () => expect(await backend.diagramAdditions(board.id)).toEqual([]));
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      const stored = JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json);
      expect(stored.elements.map((e: SceneElement) => e.type)).toEqual(["rectangle", "image"]);
    });

    it("r2-f5: a Cancel the backend refuses gives the placeholder its actions back and says why", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      await promptFor("a red fox");
      await screen.findByTestId("prompt-image-cancel");
      vi.spyOn(backend, "diagramImageCancel").mockRejectedValueOnce(new Error("socket closed"));
      fireEvent.click(screen.getByTestId("prompt-image-cancel"));
      expect((await screen.findByTestId("diagram-notice")).textContent).toContain("socket closed");
      expect(await screen.findByTestId("prompt-image-cancel")).toBeTruthy();
      expect(screen.getByTestId("prompt-image-status").textContent).toMatch(/^Generating…/);
      expect(placeholders()).toHaveLength(1);
    });

    it("r2-f5: a placeholder Cancel couldn't remove while its board's canvas loaded is removed once it is ready", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      await promptFor("a red fox");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      let releaseMermaid!: (s: DiagramScene) => void;
      mermaidToScene.mockReturnValueOnce(new Promise<DiagramScene>((r) => { releaseMermaid = r; }));
      backend.queueDiagramAddition(board.id, "flowchart LR\nA-->B");
      announce(board.id);
      await waitFor(() => expect(mermaidToScene).toHaveBeenCalled());
      fireEvent.click(screen.getByTestId("prompt-image-cancel"));
      // Away and back while the canvas is still loading.
      hold.on = true;
      fireEvent.click(screen.getByTestId("diagram-board-add"));
      await waitFor(() => expect(screen.getAllByTestId("diagram-board-tab")).toHaveLength(2));
      fireEvent.click(screen.getAllByTestId("diagram-board-tab")[0]);
      await waitFor(() => expect(lastCanvas().props.registryKey).toBe(`t1:${board.id}`));
      await act(async () => { releaseMermaid({ elements: [rect("m")], files: {} }); });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      hold.on = false;
      act(() => hold.release.splice(0).forEach((f) => f()));
      await waitFor(() => expect(placeholders()).toHaveLength(0));
      await waitFor(async () => expect(JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json).elements.some((e: SceneElement) => (e.customData as { promptImagePending?: string } | undefined)?.promptImagePending)).toBe(false));
    });

    it("r2-f6: Cancel alone starts a queued fourth request", async () => {
      const backend = new MemoryBackend();
      (window as unknown as { __WS_EMIT__: (e: string, p?: unknown) => void }).__WS_EMIT__ = (_e, p) => listeners.forEach((l) => l({ payload: p }));
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      for (const p of ["1", "2", "3"]) await promptFor(p);
      await waitFor(() => expect(spawns()).toHaveLength(3));
      backend.queueDiagramPromptImage(board.id, "a fourth", "square");
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(spawns()).toHaveLength(3);
      fireEvent.click(screen.getAllByTestId("prompt-image-cancel")[0]);
      await waitFor(() => expect(spawns()).toHaveLength(4));
      delete (window as unknown as { __WS_EMIT__?: unknown }).__WS_EMIT__;
    });

    it("r3-f1: switching boards saves the outgoing drawing first, so an image for that board lands on top of it", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [ideas] = await backend.diagramListBoards("t1");
      await promptFor("a red fox");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      const api = lastCanvas().api;
      api.elements = [...api.elements, rect("drawn", -900)];
      api.pending = { elements: api.elements, files: {} };
      flushedOnUnmount.count = 0;
      const saves = vi.spyOn(backend, "diagramSaveScene");
      fireEvent.click(screen.getByTestId("diagram-board-add"));
      await waitFor(() => expect(lastCanvas().props.registryKey).not.toBe(`t1:${ideas.id}`));
      expect(flushedOnUnmount.count).toBe(0);
      expect(saves.mock.calls.some(([id, json]) => id === ideas.id && json.includes('"drawn"'))).toBe(true);
      const [g] = await backend.diagramAdditions(ideas.id);
      await backend.finishDiagramImage(g.id, { image });
      announce(ideas.id);
      await waitFor(async () => expect(await backend.diagramAdditions(ideas.id)).toEqual([]));
      const stored = JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json);
      expect(stored.elements.map((e: SceneElement) => e.id)).toContain("drawn");
      expect(stored.elements.map((e: SceneElement) => e.type)).toEqual(["rectangle", "image"]);
    });

    it("r3-f2: a write that settles while the tile fetches its boards makes it fetch again", async () => {
      const backend = new MemoryBackend();
      const board = await backend.diagramCreateBoard("t1", "Ideas");
      await renderTile(backend);
      lastCanvas().api.pending = { elements: [rect("drawn", -900)], files: {} };
      const realSave = backend.diagramSaveScene.bind(backend);
      let releaseSave!: () => void;
      const held = new Promise<void>((r) => { releaseSave = r; });
      let saved!: Promise<void>;
      vi.spyOn(backend, "diagramSaveScene").mockImplementationOnce((id: string, json: string) => (saved = held.then(() => realSave(id, json))));
      cleanup();
      // The list is read before the save lands, and returned after it did.
      const realList = backend.diagramListBoards.bind(backend);
      vi.spyOn(backend, "diagramListBoards").mockImplementationOnce(async (tile: string) => {
        const stale = await realList(tile);
        releaseSave();
        await saved;
        await new Promise((r) => setTimeout(r, 5));
        return stale;
      });
      await renderTile(backend);
      expect(sceneOf(lastCanvas().props.initialScene).elements.map((e) => e.id)).toEqual(["drawn"]);
      expect(JSON.parse((await realList("t1"))[0].scene_json).elements.map((e: SceneElement) => e.id)).toEqual(["drawn"]);
      expect(board.id).toBeTruthy();
    });

    it("r3-f3: after a refused Cancel the tile looks again, so a result it held back is placed", async () => {
      const backend = new MemoryBackend();
      await renderTile(backend);
      const [board] = await backend.diagramListBoards("t1");
      await promptFor("a red fox");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      let releaseMermaid!: (s: DiagramScene) => void;
      mermaidToScene.mockReturnValueOnce(new Promise<DiagramScene>((r) => { releaseMermaid = r; }));
      backend.queueDiagramAddition(board.id, "flowchart LR\nA-->B");
      announce(board.id);
      await waitFor(() => expect(mermaidToScene).toHaveBeenCalled());
      const [g] = (await backend.diagramAdditions(board.id)).filter((a) => a.kind === "prompt_image");
      await backend.finishDiagramImage(g.id, { image });
      announce(board.id);
      vi.spyOn(backend, "diagramImageCancel").mockRejectedValueOnce(new Error("socket closed"));
      fireEvent.click(screen.getByTestId("prompt-image-cancel"));
      await act(async () => { releaseMermaid({ elements: [rect("m")], files: {} }); });
      await screen.findByTestId("diagram-notice");
      await waitFor(async () => expect((await backend.diagramAdditions(board.id)).map((a) => a.id)).not.toContain(g.id));
      expect(lastCanvas().api.elements.filter((e) => e.type === "image")).toHaveLength(1);
      expect(placeholders()).toHaveLength(0);
    });

    it("r3-f4: a placeholder whose generation is gone is removed when the tile opens", async () => {
      const backend = new MemoryBackend();
      const board = await backend.diagramCreateBoard("t1", "Ideas");
      await renderTile(backend);
      await promptFor("a red fox");
      await waitFor(() => expect(placeholders()).toHaveLength(1));
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      cleanup();
      const [g] = await backend.diagramAdditions(board.id);
      await backend.diagramImageCancel(g.id);
      const stale = JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json);
      expect(stale.elements).toHaveLength(1);
      await renderTile(backend);
      await waitFor(() => expect(placeholders()).toHaveLength(0));
      await waitFor(async () => expect(JSON.parse((await backend.diagramListBoards("t1"))[0].scene_json).elements).toEqual([]));
      expect(screen.queryByTestId("prompt-image-placeholder")).toBeNull();
    });

    it("starts an agent's queued generation with a placeholder, and places an agent's image beside the drawing", async () => {
      const backend = new MemoryBackend();
      const board = await backend.diagramCreateBoard("t1", "Ideas");
      await backend.diagramSaveScene(board.id, JSON.stringify({ elements: [rect("mine", 0)], files: {} }));
      await renderTile(backend);
      backend.queueDiagramPromptImage(board.id, "a lighthouse", "portrait");
      await backend.queueDiagramImage(board.id, { dataURL: "data:image/png;base64,AA==", width: 200, height: 100 }, "logo.png");
      announce(board.id);
      await waitFor(() => expect(spawns()).toHaveLength(1));
      await waitFor(() => expect(lastCanvas().api.elements.map((e) => e.type)).toEqual(["rectangle", "rectangle", "image"]));
      const [, ph, pic] = lastCanvas().api.elements;
      expect(ph.width / ph.height).toBeCloseTo(2 / 3);
      expect(pic).toMatchObject({ width: 200, height: 100 });
      expect(pic.x).toBeGreaterThan(100);
      expect((await backend.diagramAdditions(board.id)).map((a) => [a.kind, a.status])).toEqual([["prompt_image", "running"]]);
    });
  });
});
