/**
 * A Sketch board's Excalidraw canvas (ADR 062, ported from Kaksin's island):
 * Excalidraw loads only when a Sketch board is shown (the Diagram tile's lazy
 * loader). It shows the board's scene (live, or as it was at the playhead),
 * follows what the agent draws, outlines what show_board points at, and hands
 * my changes over — debounced, once the pointer is up, as the board they were
 * made on (its id) with what it was when I started — merging a scene that
 * arrives meanwhile under them. Changes Excalidraw makes on its own (fonts
 * measured, elements normalised) are not mine.
 */
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { loadExcalidraw } from "../../diagram/excalidraw-loader";
import { canvasScene, labelOf, mergeScenes, parseScene, sceneSignature, type SketchElement } from "../../domain/pair-pilot/sketch";
import type { BoardRegion } from "../../domain/pair-pilot/tool-host";

type ExcalidrawModule = Awaited<ReturnType<typeof loadExcalidraw>>;
/* eslint-disable @typescript-eslint/no-explicit-any */
type Api = any;

export interface SketchBoardHandle {
  /** My changes not handed over yet, now. */
  flushNow(): void;
  /** I changed the canvas and it isn't handed over yet. */
  pending(): boolean;
  elements(): SketchElement[];
}

export interface SketchBoardProps {
  path: string;
  /** The board's immutable id: my changes are that board's, never one that replaced it. */
  boardId?: string;
  scene: string;
  editable: boolean;
  /** What to bring into view: the elements being drawn, or show_board's elements or region. */
  follow: string[] | BoardRegion | null;
  /** What to outline (show_board). */
  outline: string[] | BoardRegion | null;
  /** Fit what's followed in view (show_board), rather than just scrolling to it. */
  fit: boolean;
  onLocalChange(edit: { path: string; boardId?: string; scene: string; base: string }): void;
  /** The elements I selected (pointing, for a chip). */
  onSelection(path: string, elements: Array<{ id: string; type: string; label: string }>): void;
}

declare global {
  interface Window {
    /** The open Sketch boards' canvases by path, for CDP/E2E checks. */
    __WS_PAIR_SKETCH__?: Record<string, { api: ExcalidrawImperativeAPI; outline(): DOMRect | null; restore(elements: unknown[]): unknown[] }>;
  }
}

const key = (els: readonly SketchElement[]) => sceneSignature(els);
const restore = (mod: ExcalidrawModule, els: readonly SketchElement[]) => (mod.restoreElements as unknown as (e: readonly SketchElement[], l: null, o: object) => SketchElement[])(els, null, { refreshDimensions: false, repairBindings: true });

export const SketchBoard = forwardRef<SketchBoardHandle, SketchBoardProps>(function SketchBoard(props, ref) {
  const [mod, setMod] = useState<ExcalidrawModule | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [initial] = useState(() => parseScene(props.scene));
  const hostRef = useRef<HTMLDivElement | null>(null);
  const outlineRef = useRef<HTMLDivElement | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const [api, setApi] = useState<Api | null>(null);
  // The canvas's state (kept outside React: Excalidraw reports changes all the time).
  const state = useRef({
    applied: props.scene,
    appliedKey: "",
    path: props.path,
    boardId: props.boardId,
    dirty: false,
    dirtyPath: "",
    dirtyBoardId: undefined as string | undefined,
    dirtyBase: "",
    timer: 0 as ReturnType<typeof setTimeout> | 0,
    selTimer: 0 as ReturnType<typeof setTimeout> | 0,
    lastSel: "",
    lastFlush: -Infinity,
    lastInput: -Infinity,
    pointerDown: false,
    lastFollow: "",
  });

  useEffect(() => {
    let alive = true;
    loadExcalidraw().then(
      (m) => alive && setMod(m),
      (e) => alive && setError(String(e)),
    );
    return () => {
      alive = false;
    };
  }, []);

  const current = (): string => {
    if (!api) return state.current.applied;
    return canvasScene(state.current.applied, (api.getSceneElementsIncludingDeleted() as SketchElement[]).filter((e) => !e.isDeleted), (api.getFiles() ?? {}) as Record<string, unknown>);
  };

  const flush = (): void => {
    state.current.timer = 0;
    if (!state.current.dirty || !api) return;
    const st = api.getAppState();
    if (st.newElement || st.editingTextElement || st.resizingElement || st.selectedLinearElement?.isDragging || state.current.pointerDown) {
      state.current.timer = setTimeout(flush, 300);
      return;
    }
    const scene = current();
    state.current.dirty = false;
    state.current.lastFlush = performance.now();
    state.current.applied = scene;
    state.current.appliedKey = key(api.getSceneElements());
    propsRef.current.onLocalChange({ path: state.current.dirtyPath, ...(state.current.dirtyBoardId !== undefined ? { boardId: state.current.dirtyBoardId } : {}), scene, base: state.current.dirtyBase });
  };

  const flushNow = (): void => {
    if (state.current.timer) clearTimeout(state.current.timer);
    state.current.timer = 0;
    const down = state.current.pointerDown;
    state.current.pointerDown = false;
    flush();
    state.current.pointerDown = down;
  };

  const drawOutline = (): void => {
    const el = outlineRef.current;
    const target = propsRef.current.outline;
    if (!el) return;
    if (!api || !target || (Array.isArray(target) && !target.length) || !mod) {
      el.hidden = true;
      return;
    }
    let x1: number, y1: number, x2: number, y2: number;
    if (Array.isArray(target)) {
      const els = (api.getSceneElements() as SketchElement[]).filter((e) => target.includes(e.id));
      if (!els.length) {
        el.hidden = true;
        return;
      }
      x1 = Math.min(...els.map((e) => Math.min(e.x, e.x + e.width)));
      y1 = Math.min(...els.map((e) => Math.min(e.y, e.y + e.height)));
      x2 = Math.max(...els.map((e) => Math.max(e.x, e.x + e.width)));
      y2 = Math.max(...els.map((e) => Math.max(e.y, e.y + e.height)));
    } else {
      x1 = target.x;
      y1 = target.y;
      x2 = target.x + target.width;
      y2 = target.y + target.height;
    }
    const state = api.getAppState();
    const a = mod.sceneCoordsToViewportCoords({ sceneX: x1, sceneY: y1 }, state);
    const b = mod.sceneCoordsToViewportCoords({ sceneX: x2, sceneY: y2 }, state);
    const box = hostRef.current?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const pad = 8;
    Object.assign(el.style, { left: `${a.x - box.left - pad}px`, top: `${a.y - box.top - pad}px`, width: `${b.x - a.x + pad * 2}px`, height: `${b.y - a.y + pad * 2}px` });
    el.hidden = false;
  };

  const apply = (scene: string, switched: boolean): void => {
    if (!api || !mod) return;
    let next = scene;
    // My changes not handed over yet stay over the incoming scene of the same board (per element).
    const merging = state.current.dirty && !switched;
    if (merging) next = mergeScenes(state.current.applied, scene, current());
    state.current.applied = scene;
    const parsed = parseScene(next);
    const files = Object.values(parsed.files ?? {});
    if (files.length) api.addFiles(files);
    api.updateScene({ elements: restore(mod, parsed.elements), captureUpdate: "NEVER" });
    // What's shown now, as Excalidraw has it (its normalising isn't a change of mine).
    state.current.appliedKey = merging ? key(parseScene(scene).elements) : key(api.getSceneElements());
  };

  useImperativeHandle(ref, () => ({ flushNow, pending: () => state.current.dirty, elements: () => (api ? (api.getSceneElements() as SketchElement[]).map((e) => ({ ...e })) : []) }));

  // The canvas listed for checks.
  useEffect(() => {
    if (!api) return;
    const reg = (window.__WS_PAIR_SKETCH__ ??= {});
    const path = props.path;
    reg[path] = { api, outline: () => (outlineRef.current && !outlineRef.current.hidden ? outlineRef.current.getBoundingClientRect() : null), restore: (els) => (mod ? restore(mod, els as SketchElement[]) : els) };
    return () => {
      if (reg[path]?.api === api) delete reg[path];
    };
  });

  // Excalidraw loads its initial data after the API is ready: what arrives meanwhile waits for it.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!api || ready) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      if (!api.getAppState?.().isLoading) setReady(true);
      else timer = setTimeout(check, 50);
    };
    check();
    return () => clearTimeout(timer);
  }, [api, ready]);

  // A new scene, or another board: my changes to the one shown go first, as that board's.
  useEffect(() => {
    if (!api || !ready) return;
    const switched = state.current.path !== props.path || state.current.boardId !== props.boardId;
    if (switched) {
      if (state.current.dirty) flushNow();
      state.current.dirty = false;
      state.current.path = props.path;
      state.current.boardId = props.boardId;
      state.current.lastFollow = "";
    }
    if (props.scene !== state.current.applied || switched) apply(props.scene, switched);
    drawOutline();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, ready, props.scene, props.path, props.boardId]);

  // The camera: the element being drawn, or what show_board points at (fitted).
  useEffect(() => {
    if (!api) return;
    const target = props.follow;
    const k = JSON.stringify(target ?? null) + String(props.fit);
    if (!target || (Array.isArray(target) && !target.length) || k === state.current.lastFollow) {
      if (!target) state.current.lastFollow = "";
      drawOutline();
      return;
    }
    state.current.lastFollow = k;
    if (!Array.isArray(target)) {
      const st = api.getAppState();
      const z = Math.max(0.1, Math.min(st.zoom.value, (st.width * 0.85) / target.width, (st.height * 0.85) / target.height, 2));
      api.updateScene({ appState: { zoom: { value: z }, scrollX: st.width / (2 * z) - (target.x + target.width / 2), scrollY: st.height / (2 * z) - (target.y + target.height / 2) }, captureUpdate: "NEVER" });
    } else {
      const els = (api.getSceneElements() as SketchElement[]).filter((e) => target.includes(e.id));
      if (els.length) api.scrollToContent(els, props.fit ? { fitToViewport: true, viewportZoomFactor: 0.7, animate: true, duration: 400 } : { fitToViewport: false, animate: true, duration: 300 });
    }
    drawOutline();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, JSON.stringify(props.follow), props.fit, props.scene]);

  useEffect(() => {
    drawOutline();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(props.outline), api]);

  // A drag is one change, handed over once the pointer is up; my input tells my changes from Excalidraw's.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const input = () => (state.current.lastInput = performance.now());
    const down = () => {
      state.current.pointerDown = true;
      input();
    };
    const up = () => (state.current.pointerDown = false);
    const events = ["pointerup", "keydown", "paste", "drop", "input"] as const;
    for (const ev of events) host.addEventListener(ev, input, { capture: true });
    host.addEventListener("pointerdown", down, { capture: true });
    window.addEventListener("pointerup", up, { capture: true });
    return () => {
      for (const ev of events) host.removeEventListener(ev, input, { capture: true });
      host.removeEventListener("pointerdown", down, { capture: true });
      window.removeEventListener("pointerup", up, { capture: true });
    };
  }, []);

  // Leaving: my pending changes are handed over.
  useEffect(
    () => () => {
      flushNow();
      if (state.current.selTimer) clearTimeout(state.current.selTimer);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api],
  );

  const changed = (elements: readonly SketchElement[], appState: Record<string, unknown>): void => {
    drawOutline();
    const selected = (appState?.selectedElementIds ?? {}) as Record<string, boolean>;
    const ids = Object.keys(selected).filter((id) => selected[id]);
    const sel = [...ids].sort().join(",");
    if (sel !== state.current.lastSel) {
      state.current.lastSel = sel;
      if (state.current.selTimer) clearTimeout(state.current.selTimer);
      // Selecting to point (a chip), not the selection drawing leaves behind.
      state.current.selTimer = setTimeout(() => {
        if (state.current.dirty || performance.now() - state.current.lastFlush < 600) return;
        const all = elements;
        propsRef.current.onSelection(propsRef.current.path, all.filter((e) => ids.includes(e.id)).map((e) => ({ id: e.id, type: e.type, label: labelOf(e, all) })));
      }, 250);
    }
    if (!propsRef.current.editable) return;
    if (key(elements) === state.current.appliedKey) return;
    // Not mine (no input lately): Excalidraw adjusting what it was given.
    if (performance.now() - state.current.lastInput > 3000) return;
    if (!state.current.dirty) {
      state.current.dirtyPath = propsRef.current.path;
      state.current.dirtyBoardId = propsRef.current.boardId;
      state.current.dirtyBase = state.current.applied;
    }
    state.current.dirty = true;
    // At most every 400 ms (Excalidraw reports changes all the time while I drag).
    if (!state.current.timer) state.current.timer = setTimeout(flush, 400);
  };

  const count = api ? (api.getSceneElements() as SketchElement[]).length : initial.elements.filter((e) => !e.isDeleted).length;
  return (
    <div ref={hostRef} data-testid="pp-sketch" data-path={props.path} data-editable={props.editable ? "true" : "false"} data-count={count} data-pp-keep-focus style={{ position: "relative", flex: 1, minHeight: 0 }}>
      <style>{".pp-sketch-outline{position:absolute;border:2px dashed #cba6f7;border-radius:6px;background:rgba(203,166,247,0.08);pointer-events:none;z-index:3}"}</style>
      {error ? (
        <div data-testid="pp-sketch-error" style={{ padding: 16, color: "#f38ba8", fontSize: 12 }}>
          Could not load the canvas: {error}
        </div>
      ) : !mod ? (
        <div data-testid="pp-sketch-loading" style={{ padding: 16, color: "#6c7086", fontSize: 12 }}>
          Loading canvas…
        </div>
      ) : (
        <div style={{ position: "absolute", inset: 0 }}>
          <mod.Excalidraw
            theme="dark"
            initialData={{ elements: restore(mod, initial.elements) as never, files: initial.files as never, appState: { viewBackgroundColor: "#ffffff" }, scrollToContent: initial.elements.length > 0 }}
            viewModeEnabled={!props.editable}
            UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false, saveAsImage: false, toggleTheme: false } }}
            excalidrawAPI={(a: Api) => {
              if (!api) {
                state.current.appliedKey = key(a.getSceneElements?.() ?? []);
                setApi(a);
              }
            }}
            onChange={(elements: readonly unknown[], appState: unknown) => changed(elements as SketchElement[], appState as Record<string, unknown>)}
          />
        </div>
      )}
      <div ref={outlineRef} data-testid="pp-board-outline" className="pp-sketch-outline" hidden />
    </div>
  );
});
