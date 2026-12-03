/**
 * Diagram tile (ADR 043): a whiteboard for thinking, built on Excalidraw.
 *
 * One tile holds several named boards. Each board's scene is stored in the
 * app database (never the workstream folder) until the user saves it to a
 * file. Agents add to boards through `diagram.add`, which queues Mermaid; this
 * tile converts each queued addition into shapes and appends them beside the
 * existing drawing, never deleting or moving the user's shapes.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { writeImage } from "@tauri-apps/plugin-clipboard-manager";
import { PlusIcon, XMarkIcon, EllipsisHorizontalIcon, Squares2X2Icon, CodeBracketIcon, SparklesIcon } from "@heroicons/react/24/outline";
import { useBackend } from "../backend/context";
import { DiagramCanvas } from "../diagram/DiagramCanvas";
import { PromptImageDialog } from "../diagram/PromptImageDialog";
import {
  MAX_RUNNING_PER_TILE,
  applyAgentImage,
  applyImageResult,
  avoidPlaceholders,
  formatElapsed,
  placeholderBeside,
  placeholderBesideDrawing,
  placeholderElement,
  placeholderFor,
  placeholderId,
  placeholderRect,
  promptImageMeta,
  removePlaceholder,
  type PromptImageMeta,
} from "../diagram/prompt-image";
import { loadExcalidraw, mermaidToScene, paletteElements } from "../diagram/excalidraw-loader";
import { PALETTE, type PaletteItem, type PaletteKind } from "../diagram/palette";
import {
  appendElements,
  expandSelection,
  liveElements,
  nextBoardName,
  parseScene,
  placeBeside,
  sceneBounds,
  serializeScene,
  toExcalidrawClipboard,
  toExcalidrawFile,
  type DiagramScene,
  type SceneElement,
} from "../diagram/scene";
import type { DiagramAddition, DiagramBoard, PromptImageQuality, PromptImageShape } from "../diagram/types";
import { writeTextToClipboard } from "../domain/clipboard";
import { joinPath } from "../domain/platform";

interface Props {
  tileId: string;
  workstreamDir?: string | null;
  configJson?: string;
  onConfigChange?: (configJson: string) => void;
}

type Notice = { kind: "ok" | "error"; text: string } | null;

/** A Prompt image generation (ADR 048). */
type Generation = Extract<DiagramAddition, { kind: "prompt_image" }>;
const isGeneration = (a: DiagramAddition): a is Generation => a.kind === "prompt_image";

/** What is drawn over the canvas: generation placeholders (in screen px) and the selection. */
interface Overlay {
  boardId: string;
  placeholders: Array<{ id: string; left: number; top: number; width: number; height: number }>;
  selected: string[];
  /** The one selected element, when it is an image: its id and, if generated, how it was made. */
  image: { id: string; meta: PromptImageMeta | null } | null;
}

/** A selected image given to the image tool to edit (US-5). */
type Reference = { elementId: string; dataURL: string };

type SceneEdit = (scene: DiagramScene) => { scene: DiagramScene; select?: string[] } | null;

const KINDS: PaletteKind[] = ["Flow", "Sequence", "Class", "State"];

function readConfig(json?: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

const fileSafe = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "board";

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * The tile's boards, creating "Board 1" for a new tile. Shared per tile while
 * in flight, so a remount (or React's double-run effects) never creates two.
 */
const loading = new Map<string, Promise<DiagramBoard[]>>();
/**
 * Agent additions are applied one at a time per tile, across mounts: a tile
 * that closes and reopens waits for the old mount's last write before it
 * loads, so it never starts from a scene that is about to change.
 */
const additionChains = new Map<string, Promise<void>>();
/**
 * Every write of a board's scene, across mounts (r2-f1): the canvas's saves
 * (an unmount's flush included) and the tile's own edits land in the order
 * they were made, and a tile loading a board first waits for them.
 */
const boardWrites = new Map<string, Promise<unknown>>();
/** Bumped when a board's write is queued and when it lands (r3-f2). */
const boardRevisions = new Map<string, number>();
const bump = (boardId: string) => boardRevisions.set(boardId, (boardRevisions.get(boardId) ?? 0) + 1);
function writeBoard(boardId: string, write: () => Promise<void>): Promise<void> {
  bump(boardId);
  const next = (boardWrites.get(boardId) ?? Promise.resolve()).catch(() => {}).then(write);
  boardWrites.set(boardId, next);
  void next.catch(() => {}).finally(() => {
    bump(boardId);
    if (boardWrites.get(boardId) === next) boardWrites.delete(boardId);
  });
  return next;
}
const boardSettled = (boardId: string) => (boardWrites.get(boardId) ?? Promise.resolve()).catch(() => {});

function loadBoards(backend: ReturnType<typeof useBackend>, tileId: string): Promise<DiagramBoard[]> {
  let p = loading.get(tileId);
  if (!p) {
    p = (async () => {
      await additionChains.get(tileId);
      // A closing mount may still be writing these boards: the list is only
      // taken once no write was queued, in flight or landed while it was read.
      let list: DiagramBoard[] = [];
      for (let attempt = 0; attempt < 5; attempt++) {
        const before = new Map(boardRevisions);
        list = await backend.diagramListBoards(tileId);
        const busy = list.some((b) => boardWrites.has(b.id));
        if (busy) await Promise.all(list.map((b) => boardSettled(b.id)));
        if (!busy && list.every((b) => boardRevisions.get(b.id) === before.get(b.id))) break;
      }
      return list.length > 0 ? list : [await backend.diagramCreateBoard(tileId, nextBoardName([]))];
    })().finally(() => loading.delete(tileId));
    loading.set(tileId, p);
  }
  return p;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));

export default function DiagramTile({ tileId, workstreamDir, configJson, onConfigChange }: Props) {
  const backend = useBackend();
  const [boards, setBoards] = useState<DiagramBoard[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(() => {
    const id = readConfig(configJson).activeBoardId;
    return typeof id === "string" ? id : null;
  });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mermaid, setMermaid] = useState<{ text: string; error: string | null; busy: boolean } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  // The canvas on screen and the board it belongs to.
  const [canvas, setCanvas] = useState<{ boardId: string; api: ExcalidrawImperativeAPI } | null>(null);
  /** The open Prompt image dialog: its pre-filled values and the image it may edit. */
  const [promptDialog, setPromptDialog] = useState<{ initial: { prompt: string; shape: PromptImageShape; quality?: PromptImageQuality } | null; reference: Reference | null } | null>(null);
  const [generations, setGenerations] = useState<Map<string, Generation>>(new Map());
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Generations the user cancelled or dismissed: never placed, even when placement was already queued. */
  const cancelled = useRef(new Set<string>());
  /** Cancelled or dismissed generations whose placeholder is still to be removed (board id). */
  const cleanups = useRef(new Map<string, string>());
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  /** Images placed on a board that wasn't showing, selected when it opens. */
  const [selectOnOpen, setSelectOnOpen] = useState<ReadonlyMap<string, string[]>>(new Map());
  const scenes = useRef(new Map<string, DiagramScene>());
  const latest = useRef({ boards, activeId, canvas, configJson });
  useEffect(() => { latest.current = { boards, activeId, canvas, configJson }; });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Load the tile's boards; a new tile starts with "Board 1".
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const list = await loadBoards(backend, tileId);
        if (!alive) return;
        for (const b of list) if (!scenes.current.has(b.id)) scenes.current.set(b.id, parseScene(b.scene_json));
        setBoards(list);
        setActiveId((current) => (current && list.some((b) => b.id === current) ? current : list[0].id));
      } catch (e) {
        if (alive) setLoadError(errorText(e));
      }
    })();
    return () => { alive = false; };
  }, [backend, tileId]);

  /** The open canvas's pending-save controls, by board (see DiagramCanvas). */
  const controls = useRef(new Map<string, { discard: () => void; flush: () => void }>());

  const activate = useCallback((id: string) => {
    // The outgoing canvas's pending save is written first, so its board's
    // stored scene is current before anything writes it offscreen (r3-f1).
    const outgoing = latest.current.activeId;
    if (outgoing && outgoing !== id) controls.current.get(outgoing)?.flush();
    // Known at once, so an addition in flight never writes to a board that is opening.
    latest.current = { ...latest.current, activeId: id };
    setActiveId(id);
    setConfirmDelete(null);
    // The dialog belongs to the board it was opened on (and its reference).
    setPromptDialog(null);
    const cfg = readConfig(latest.current.configJson);
    if (cfg.activeBoardId !== id) onConfigChange?.(JSON.stringify({ ...cfg, activeBoardId: id }));
  }, [onConfigChange]);

  /**
   * Stores a board's scene; rejects when it was not saved. Every write of a
   * board (the canvas's saves and the tile's own edits) goes through one
   * chain per board, shared across mounts (`writeBoard`), so they land in
   * the order they were made.
   */
  const persistScene = useCallback((boardId: string, scene: DiagramScene) => {
    scenes.current.set(boardId, scene);
    const json = serializeScene(scene);
    return writeBoard(boardId, () => backend.diagramSaveScene(boardId, json));
  }, [backend]);

  const saveScene = useCallback((boardId: string, scene: DiagramScene) => {
    return persistScene(boardId, scene).catch((e) => {
      setNotice({ kind: "error", text: `Could not save the board: ${errorText(e)}` });
    });
  }, [persistScene]);

  /** The drawing on screen for the active board, or the stored one. */
  const currentScene = useCallback((): DiagramScene => {
    const { canvas: c, activeId: id } = latest.current;
    const a = c && c.boardId === id ? c.api : null;
    if (a) return { elements: a.getSceneElements() as unknown as SceneElement[], files: a.getFiles() as Record<string, unknown> };
    return (id && scenes.current.get(id)) || { elements: [], files: {} };
  }, []);

  const selectedIds = useCallback((): string[] => {
    const a = latest.current.canvas?.api;
    if (!a) return [];
    return Object.entries(a.getAppState().selectedElementIds ?? {}).filter(([, on]) => on).map(([id]) => id);
  }, []);

  /** Appends shapes to the active canvas (undoable), selecting them. */
  const addToCanvas = useCallback(async (added: DiagramScene, place: "beside" | "center") => {
    const a = latest.current.canvas?.api;
    if (!a) throw new Error("The canvas is still loading");
    const ex = await loadExcalidraw();
    const existing = a.getSceneElementsIncludingDeleted() as unknown as SceneElement[];
    let positioned = added.elements as SceneElement[];
    if (place === "beside") positioned = placeBeside(liveElements(existing), positioned);
    else {
      const s = a.getAppState();
      const b = sceneBounds(positioned);
      if (b) {
        const cx = -s.scrollX + s.width / 2 / s.zoom.value;
        const cy = -s.scrollY + s.height / 2 / s.zoom.value;
        const dx = cx - (b.minX + b.maxX) / 2;
        const dy = cy - (b.minY + b.maxY) / 2;
        positioned = positioned.map((e) => ({ ...e, x: e.x + dx, y: e.y + dy }));
      }
    }
    const next = appendElements(existing, positioned);
    const fresh = next.slice(existing.length);
    const files = Object.values(added.files);
    if (files.length > 0) a.addFiles(files as never);
    a.updateScene({
      elements: next as never,
      appState: { selectedElementIds: Object.fromEntries(fresh.map((e) => [e.id, true])) } as never,
      captureUpdate: ex.CaptureUpdateAction.IMMEDIATELY,
    });
    return { elements: next, files: { ...(a.getFiles() as Record<string, unknown>), ...added.files } } as DiagramScene;
  }, []);

  /** Redraws the placeholders and selection from the canvas on screen. */
  const overlayKey = useRef("");
  const refreshOverlay = useCallback(() => {
    const { canvas: c, activeId: id } = latest.current;
    let next: Overlay | null = null;
    if (c && c.boardId === id) {
      const s = c.api.getAppState();
      const zoom = s.zoom.value;
      const placeholders = (c.api.getSceneElements() as unknown as SceneElement[]).flatMap((e) => {
        const pid = placeholderId(e);
        return pid ? [{ id: pid, left: (e.x + s.scrollX) * zoom, top: (e.y + s.scrollY) * zoom, width: e.width * zoom, height: e.height * zoom }] : [];
      });
      const selected = Object.entries(s.selectedElementIds ?? {}).filter(([, on]) => on).map(([sid]) => sid);
      const one = selected.length === 1 ? (c.api.getSceneElements() as unknown as SceneElement[]).find((e) => e.id === selected[0]) : undefined;
      const image = one && one.type === "image" ? { id: one.id, meta: promptImageMeta(one) } : null;
      next = { boardId: c.boardId, placeholders, selected, image };
    }
    const key = JSON.stringify(next);
    if (key === overlayKey.current) return;
    overlayKey.current = key;
    setOverlay(next);
  }, []);
  const overlayFrame = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleOverlay = useCallback(() => {
    if (overlayFrame.current !== null) return;
    overlayFrame.current = setTimeout(() => {
      overlayFrame.current = null;
      if (mounted.current) refreshOverlay();
    }, 16);
  }, [refreshOverlay]);
  useEffect(() => () => { if (overlayFrame.current !== null) clearTimeout(overlayFrame.current); }, []);

  /** Where a new placeholder goes on screen: the centre of the view of `boardId`, when it shows. */
  const viewCenter = useCallback((boardId: string): { x: number; y: number } | null => {
    const { canvas: c, activeId: id } = latest.current;
    if (!c || c.boardId !== boardId || id !== boardId) return null;
    const s = c.api.getAppState();
    return { x: -s.scrollX + s.width / 2 / s.zoom.value, y: -s.scrollY + s.height / 2 / s.zoom.value };
  }, []);

  /**
   * Changes a board's scene: through its canvas when it is on screen (never
   * behind the canvas's back), else its stored scene. False when the board is
   * on screen but its canvas isn't ready yet.
   */
  const editBoard = useCallback(async function editBoard(boardId: string, edit: SceneEdit): Promise<boolean> {
    const { activeId: active, canvas: c, boards: list } = latest.current;
    if (boardId === active) {
      if (!c || c.boardId !== boardId) return false;
      // Loaded first: from reading the canvas to queuing the write nothing awaits,
      // so no save of the canvas can slip in between.
      const ex = await loadExcalidraw();
      const now = latest.current;
      if (now.activeId !== boardId || now.canvas !== c) return editBoard(boardId, edit);
      const a = c.api;
      const files = a.getFiles() as Record<string, unknown>;
      const result = edit({ elements: a.getSceneElementsIncludingDeleted() as unknown as SceneElement[], files });
      if (!result) return true;
      // The canvas's pending save predates this edit: it must never land after it.
      controls.current.get(boardId)?.discard();
      const fresh = Object.entries(result.scene.files).filter(([id]) => !(id in files)).map(([, f]) => f);
      if (fresh.length > 0) a.addFiles(fresh as never);
      a.updateScene({
        elements: result.scene.elements as never,
        ...(result.select ? { appState: { selectedElementIds: Object.fromEntries(result.select.map((id) => [id, true])) } as never } : {}),
        captureUpdate: ex.CaptureUpdateAction.NEVER,
      });
      await persistScene(boardId, { elements: result.scene.elements, files: { ...files, ...result.scene.files } });
      refreshOverlay();
      return true;
    }
    // Its canvas is still on screen (being switched away from): wait for the next pass.
    if (c && c.boardId === boardId) return false;
    const board = list?.find((b) => b.id === boardId);
    const stored = scenes.current.get(boardId) ?? (board ? parseScene(board.scene_json) : { elements: [], files: {} });
    const result = edit(stored);
    if (!result) return true;
    await persistScene(boardId, result.scene);
    const select = result.select;
    if (select && mounted.current) setSelectOnOpen((m) => new Map(m).set(boardId, select));
    return true;
  }, [persistScene, refreshOverlay]);

  /** A generation shows a placeholder on its board: right of its reference, else at the view's centre, else beside the drawing. */
  const ensurePlaceholder = useCallback((g: Generation) => {
    const center = viewCenter(g.board_id);
    return editBoard(g.board_id, (scene) => {
      if (placeholderFor(scene.elements, g.id)) return null;
      const refId = g.payload.reference?.elementId;
      const rect = (refId && placeholderBeside(scene.elements, refId, g.payload.shape))
        || (center ? placeholderRect(g.payload.shape, center) : placeholderBesideDrawing(scene.elements, g.payload.shape));
      return { scene: { elements: [...scene.elements, placeholderElement(g.id, avoidPlaceholders(rect, scene.elements))], files: scene.files } };
    });
  }, [editBoard, viewCenter]);

  const dropPlaceholder = useCallback((boardId: string, id: string) =>
    editBoard(boardId, (scene) => (placeholderFor(scene.elements, id) ? { scene: { ...scene, elements: removePlaceholder(scene.elements, id) } } : null)), [editBoard]);

  /** Removes the placeholders of stopped generations; one whose board's canvas is loading waits for it. */
  const cleanUp = useCallback(async () => {
    for (const [id, boardId] of [...cleanups.current]) {
      if (!(latest.current.boards ?? []).some((b) => b.id === boardId)) {
        cleanups.current.delete(id);
        continue;
      }
      if (await dropPlaceholder(boardId, id)) {
        cleanups.current.delete(id);
        if (mounted.current) setCancelling((s) => {
          const next = new Set(s);
          next.delete(id);
          return next;
        });
      }
    }
  }, [dropPlaceholder]);

  /** Runs after the tile's other writes, so placing, swapping and saving never interleave. */
  const enqueue = useCallback((work: () => Promise<void>, failure = "") => {
    const next = (additionChains.get(tileId) ?? Promise.resolve())
      .then(work)
      .catch((e) => { if (mounted.current) setNotice({ kind: "error", text: `${failure}${errorText(e)}` }); });
    additionChains.set(tileId, next);
    return next;
  }, [tileId]);

  // Agent additions: convert queued Mermaid and append it. An addition is
  // resolved only once the scene holding it is saved; until then it stays
  // pending and is tried again on the next event or mount.
  const processAdditions = useCallback(() => {
    const run = async () => {
      const list = latest.current.boards;
      if (!list || !mounted.current) return;
      // Placeholders of stopped generations whose canvas wasn't ready before.
      await cleanUp();
      const perBoard: Array<[DiagramBoard, DiagramAddition[]]> = [];
      for (const board of list) perBoard.push([board, await backend.diagramAdditions(board.id)]);
      // Generations, for the placeholders' state (running, failed…).
      const gens = new Map<string, Generation>(perBoard.flatMap(([, all]) => all.filter(isGeneration).map((g) => [g.id, g] as const)));
      const publish = () => { if (mounted.current) setGenerations(new Map(gens)); };
      publish();
      // Placeholders whose generation is gone (cancelled or deleted, maybe by
      // an earlier mount) are removed quietly (r3-f4).
      for (const [board, all] of perBoard) {
        const known = new Set(all.map((a) => a.id));
        await editBoard(board.id, (scene) => {
          const stale = new Set(liveElements(scene.elements).map(placeholderId).filter((pid): pid is string => !!pid && !known.has(pid)));
          if (stale.size === 0) return null;
          return { scene: { ...scene, elements: scene.elements.filter((e) => !stale.has(placeholderId(e) ?? "")) } };
        });
      }
      for (const [board, all] of perBoard) {
        for (const addition of all) {
          if (!mounted.current) return;
          if (isGeneration(addition)) {
            if (cancelled.current.has(addition.id)) continue;
            let g = addition;
            // An agent's request starts here, when the tile has a free slot.
            if (g.status === "pending" && [...gens.values()].filter((x) => x.status === "running").length < MAX_RUNNING_PER_TILE) {
              try {
                g = (await backend.diagramImageStart(g.id)) as Generation;
                gens.set(g.id, g);
                publish();
              } catch { /* stays queued until a slot frees */ }
            }
            if (g.status === "ready") {
              const ready = g;
              let placed = false;
              const done = await editBoard(board.id, (scene) => {
                // Checked at the moment of placing: a Cancel clicked until now wins.
                if (cancelled.current.has(ready.id)) return null;
                placed = true;
                const r = applyImageResult(scene, ready);
                return { scene: r.scene, select: [r.imageId] };
              });
              if (done && placed) {
                await backend.diagramResolveAddition(g.id, null);
                gens.delete(g.id);
                publish();
              }
            } else {
              await ensurePlaceholder(g);
            }
            continue;
          }
          if (addition.status !== "pending") continue;
          if (addition.kind === "image") {
            const done = await editBoard(board.id, (scene) => {
              const r = applyAgentImage(scene, addition);
              return { scene: r.scene, select: [r.imageId] };
            });
            if (done) await backend.diagramResolveAddition(addition.id, null);
            continue;
          }
          let added: DiagramScene;
          try {
            added = await mermaidToScene(addition.mermaid);
          } catch (e) {
            if (mounted.current) await backend.diagramResolveAddition(addition.id, errorText(e)).catch(() => {});
            continue;
          }
          if (!mounted.current) return;
          // Its shapes carry the addition's id, so a retry after a failed save re-saves rather than re-adds.
          const tagged = { ...added, elements: added.elements.map((e) => ({ ...e, customData: { ...(e.customData as object | undefined), wsAdditionId: addition.id } })) };
          const has = (els: readonly SceneElement[]) => els.some((e) => (e.customData as { wsAdditionId?: string } | undefined)?.wsAdditionId === addition.id);
          const { activeId: active, canvas: c } = latest.current;
          if (board.id === active) {
            // The open board takes it through its canvas, or waits for the canvas to be ready.
            if (!c || c.boardId !== board.id) break;
            const onCanvas = currentScene();
            await persistScene(board.id, has(onCanvas.elements) ? onCanvas : await addToCanvas(tagged, "beside"));
          } else {
            // Its canvas is still on screen (being switched away from): next pass.
            if (c && c.boardId === board.id) break;
            // A board that is not on screen: its stored scene (the cache is never older) gains the shapes.
            const stored = scenes.current.get(board.id) ?? parseScene(board.scene_json);
            const elements = has(stored.elements) ? [...stored.elements] : appendElements(stored.elements, placeBeside(liveElements(stored.elements), tagged.elements));
            await persistScene(board.id, { elements, files: { ...stored.files, ...added.files } });
          }
          await backend.diagramResolveAddition(addition.id, null);
        }
      }
    };
    void enqueue(run, "Could not draw an agent's addition: ");
  }, [backend, addToCanvas, persistScene, currentScene, editBoard, ensurePlaceholder, enqueue, cleanUp]);

  useEffect(() => {
    if (boards) processAdditions();
  }, [boards, canvas, processAdditions]);

  useEffect(() => { refreshOverlay(); }, [canvas, refreshOverlay]);

  // The placeholders' timers.
  const anyRunning = [...generations.values()].some((g) => g.status === "running");
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyRunning]);

  useEffect(() => {
    const unlisten = listen<{ entity?: string; id?: string }>("state-changed", (event) => {
      if (event.payload?.entity !== "diagram") return;
      // A board of this tile, or the tile itself (a generation slot freed).
      if (event.payload.id === tileId || latest.current.boards?.some((b) => b.id === event.payload.id)) processAdditions();
    });
    return () => { void unlisten.then((stop) => stop()); };
  }, [processAdditions, tileId]);

  // ─── Boards ───
  const addBoard = async () => {
    try {
      const board = await backend.diagramCreateBoard(tileId, nextBoardName((boards ?? []).map((b) => b.name)));
      scenes.current.set(board.id, parseScene(board.scene_json));
      setBoards((list) => [...(list ?? []), board]);
      activate(board.id);
    } catch (e) {
      setNotice({ kind: "error", text: errorText(e) });
    }
  };

  const commitRename = async () => {
    if (!renaming) return;
    const { id, text } = renaming;
    setRenaming(null);
    const name = text.trim();
    if (!name || boards?.find((b) => b.id === id)?.name === name) return;
    try {
      await backend.diagramRenameBoard(id, name);
      setBoards((list) => (list ?? []).map((b) => (b.id === id ? { ...b, name } : b)));
    } catch (e) {
      setNotice({ kind: "error", text: errorText(e) });
    }
  };

  const deleteBoard = async (id: string) => {
    setConfirmDelete(null);
    if (!boards || boards.length < 2) return;
    try {
      await backend.diagramDeleteBoard(id);
      scenes.current.delete(id);
      const rest = boards.filter((b) => b.id !== id);
      setBoards(rest);
      if (activeId === id) activate(rest[0].id);
    } catch (e) {
      setNotice({ kind: "error", text: errorText(e) });
    }
  };

  // ─── Files, export, clipboard ───
  const activeBoard = boards?.find((b) => b.id === activeId) ?? null;

  const saveAs = async (ext: "excalidraw" | "svg" | "png", label: string) => {
    const base = fileSafe(activeBoard?.name ?? "board");
    const path = await save({
      title: label,
      defaultPath: workstreamDir ? joinPath(workstreamDir, `${base}.${ext}`) : `${base}.${ext}`,
      filters: [{ name: ext === "excalidraw" ? "Excalidraw" : ext.toUpperCase(), extensions: [ext] }],
    });
    if (!path) return null;
    return path.toLowerCase().endsWith(`.${ext}`) ? path : `${path}.${ext}`;
  };

  const writeText = (path: string, content: string) =>
    invoke("write_text_file", { args: { path, content, expected_hash_hex: null, line_ending: "lf", ensure_trailing_newline: true } });

  /** Runs a menu action and reports its outcome. */
  const run = async (action: () => Promise<string | null>) => {
    setMenuOpen(false);
    try {
      const done = await action();
      if (done) setNotice({ kind: "ok", text: done });
    } catch (e) {
      setNotice({ kind: "error", text: errorText(e) });
    }
  };

  const saveExcalidraw = (label: string) => async () => {
    const path = await saveAs("excalidraw", label);
    if (!path) return null;
    await writeText(path, toExcalidrawFile(currentScene()));
    return `Saved ${path}`;
  };

  const exportOptions = (scene: DiagramScene) => ({
    elements: liveElements(scene.elements) as never,
    files: scene.files as never,
    appState: { exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false },
  });

  const exportSvg = async () => {
    const path = await saveAs("svg", "Export as SVG");
    if (!path) return null;
    const ex = await loadExcalidraw();
    const svg = await ex.exportToSvg(exportOptions(currentScene()));
    await writeText(path, svg.outerHTML);
    return `Exported ${path}`;
  };

  const exportPng = async () => {
    const path = await saveAs("png", "Export as PNG");
    if (!path) return null;
    const ex = await loadExcalidraw();
    const blob = await ex.exportToBlob({ ...exportOptions(currentScene()), mimeType: "image/png" });
    await invoke("write_binary_file", { path, base64: await blobToBase64(blob) });
    return `Exported ${path}`;
  };

  /** The selection if there is one, else the whole board. */
  const pickedScene = (): DiagramScene => {
    const scene = currentScene();
    const ids = selectedIds();
    if (ids.length === 0) return scene;
    const wanted = new Set(expandSelection(scene.elements, ids));
    return { ...scene, elements: scene.elements.filter((e) => wanted.has(e.id)) };
  };

  const copyPng = async () => {
    const ex = await loadExcalidraw();
    const blob = ex.exportToBlob({ ...exportOptions(pickedScene()), mimeType: "image/png" });
    try {
      // A promised blob keeps the click's user activation (Safari/WebKit needs that).
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    } catch {
      await writeImage(new Uint8Array(await (await blob).arrayBuffer()));
    }
    return "Copied as PNG";
  };

  const copyExcalidraw = async () => {
    await writeTextToClipboard(toExcalidrawClipboard(currentScene(), selectedIds()));
    return "Copied as Excalidraw: paste it into excalidraw.com";
  };

  // ─── Mermaid and palette ───
  const importMermaid = async () => {
    if (!mermaid) return;
    setMermaid({ ...mermaid, busy: true, error: null });
    try {
      const added = await mermaidToScene(mermaid.text);
      await addToCanvas(added, "beside");
      setMermaid(null);
    } catch (e) {
      setMermaid({ ...mermaid, busy: false, error: errorText(e) });
    }
  };

  const placePaletteItem = async (item: PaletteItem) => {
    try {
      await addToCanvas({ elements: await paletteElements(item), files: {} }, "center");
    } catch (e) {
      setNotice({ kind: "error", text: errorText(e) });
    }
  };

  // ─── Prompt image (ADR 048) ───
  /** Opens the dialog, offering the selected image as a reference when exactly one image is selected. */
  const openPromptDialog = (initial: { prompt: string; shape: PromptImageShape; quality?: PromptImageQuality } | null) => {
    const c = latest.current.canvas;
    let reference: Reference | null = null;
    if (c && c.boardId === latest.current.activeId) {
      const ids = Object.entries(c.api.getAppState().selectedElementIds ?? {}).filter(([, on]) => on).map(([id]) => id);
      const one = ids.length === 1 ? (c.api.getSceneElements() as unknown as SceneElement[]).find((e) => e.id === ids[0]) : undefined;
      const file = one?.type === "image" && typeof one.fileId === "string" ? (c.api.getFiles() as Record<string, { dataURL?: string }>)[one.fileId] : undefined;
      if (one && file?.dataURL) reference = { elementId: one.id, dataURL: file.dataURL };
    }
    setPromptDialog({ initial, reference });
  };

  const generate = (prompt: string, shape: PromptImageShape, useReference: boolean, quality: PromptImageQuality) => {
    const reference = useReference ? promptDialog?.reference ?? null : null;
    setPromptDialog(null);
    const boardId = latest.current.activeId;
    if (!boardId) return;
    void enqueue(async () => {
      let g: Generation;
      try {
        g = (await backend.diagramPromptImage(boardId, prompt, shape, reference, quality)) as Generation;
      } catch (e) {
        setNotice({ kind: "error", text: errorText(e) });
        return;
      }
      if (mounted.current) setGenerations((m) => new Map(m).set(g.id, g));
      await ensurePlaceholder(g);
    });
  };

  const forget = (id: string) => setGenerations((m) => {
    const next = new Map(m);
    next.delete(id);
    return next;
  });

  /** Cancel (a running one) or Dismiss (a failed one): nothing is inserted and the placeholder goes. */
  const stopGeneration = (id: string, how: "cancel" | "dismiss") => {
    const boardId = generations.get(id)?.board_id ?? latest.current.activeId;
    // Recorded at once, so a placement queued before this can't happen.
    cancelled.current.add(id);
    setCancelling((s) => new Set(s).add(id));
    const stillCancelling = (on: boolean) => setCancelling((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
    void enqueue(async () => {
      try {
        if (how === "cancel") await backend.diagramImageCancel(id);
        else await backend.diagramResolveAddition(id, null);
      } catch (e) {
        // Not cancelled after all: the placeholder gets its actions back.
        cancelled.current.delete(id);
        if (mounted.current) {
          stillCancelling(false);
          setNotice({ kind: "error", text: `Could not ${how} the image: ${errorText(e)}` });
          // A result held back while the cancel was pending is placed now.
          processAdditions();
        }
        return;
      }
      forget(id);
      if (boardId) cleanups.current.set(id, boardId);
      await cleanUp();
    });
  };


  const retryGeneration = (id: string) => {
    void enqueue(async () => {
      try {
        const g = (await backend.diagramImageStart(id)) as Generation;
        if (mounted.current) setGenerations((m) => new Map(m).set(g.id, g));
      } catch (e) {
        setNotice({ kind: "error", text: errorText(e) });
      }
    });
  };

  useEffect(() => {
    if (!notice || notice.kind === "error") return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);

  // Read once per board when its canvas mounts: the canvas owns the scene while it is shown.
  const sceneFor = useCallback((id: string) => scenes.current.get(id) ?? { elements: [], files: {} }, []);

  if (loadError) return <div data-testid="diagram-tile" style={{ padding: 16, color: "#f38ba8" }}>Could not load the boards: {loadError}</div>;

  const pill: React.CSSProperties = { display: "flex", alignItems: "center", gap: 4, padding: "2px 8px", borderRadius: 4, border: "1px solid #45475a", background: "#313244", color: "#cdd6f4", fontSize: 12, cursor: "pointer" };
  const menuItem: React.CSSProperties = { display: "block", width: "100%", textAlign: "left", background: "transparent", border: "none", color: "#cdd6f4", padding: "5px 10px", borderRadius: 4, cursor: "pointer", fontSize: 12 };

  return (
    <div data-testid="diagram-tile" style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, background: "#1e1e2e" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 6px", borderBottom: "1px solid #313244", flexShrink: 0 }}>
        <div data-testid="diagram-board-tabs" style={{ display: "flex", alignItems: "center", gap: 4, overflowX: "auto", minWidth: 0, flex: 1 }}>
        {(boards ?? []).map((b) => {
          const active = b.id === activeId;
          return renaming?.id === b.id ? (
            <input
              key={b.id}
              data-testid="diagram-board-rename"
              autoFocus
              value={renaming.text}
              onChange={(e) => setRenaming({ id: b.id, text: e.target.value })}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void commitRename();
                if (e.key === "Escape") setRenaming(null);
              }}
              style={{ ...pill, width: 120, outline: "none", cursor: "text" }}
            />
          ) : (
            <div
              key={b.id}
              data-testid="diagram-board-tab"
              data-board-id={b.id}
              data-active={active ? "true" : "false"}
              title="Click to open, double-click to rename"
              onClick={() => activate(b.id)}
              onDoubleClick={() => setRenaming({ id: b.id, text: b.name })}
              style={{ ...pill, background: active ? "#45475a" : "transparent", borderColor: active ? "#cba6f7" : "#45475a", whiteSpace: "nowrap" }}
            >
              {b.name}
              {active && (boards?.length ?? 0) > 1 && (
                confirmDelete === b.id ? (
                  <button
                    data-testid="diagram-board-delete-confirm"
                    onClick={(e) => { e.stopPropagation(); void deleteBoard(b.id); }}
                    style={{ background: "#f38ba8", color: "#1e1e2e", border: "none", borderRadius: 3, fontSize: 11, padding: "0 4px", cursor: "pointer" }}
                  >
                    Delete?
                  </button>
                ) : (
                  <button
                    data-testid="diagram-board-delete"
                    aria-label={`Delete board ${b.name}`}
                    onClick={(e) => { e.stopPropagation(); setConfirmDelete(b.id); }}
                    style={{ background: "transparent", border: "none", color: "inherit", padding: 0, display: "flex", cursor: "pointer" }}
                  >
                    <XMarkIcon style={{ width: 12, height: 12 }} />
                  </button>
                )
              )}
            </div>
          );
        })}
        <button data-testid="diagram-board-add" title="New board" onClick={() => void addBoard()} style={{ ...pill, padding: "2px 5px" }}>
          <PlusIcon style={{ width: 13, height: 13 }} />
        </button>
        </div>
        <button data-testid="diagram-mermaid-open" onClick={() => setMermaid({ text: "", error: null, busy: false })} style={pill} title="Turn Mermaid text into editable shapes">
          <CodeBracketIcon style={{ width: 13, height: 13 }} /> Import Mermaid
        </button>
        <button data-testid="diagram-prompt-image-open" onClick={() => openPromptDialog(null)} style={pill} title="Generate an image from a prompt with Copilot">
          <SparklesIcon style={{ width: 13, height: 13 }} /> Prompt image
        </button>
        <button data-testid="diagram-palette-toggle" aria-pressed={paletteOpen} onClick={() => setPaletteOpen((v) => !v)} style={{ ...pill, borderColor: paletteOpen ? "#cba6f7" : "#45475a" }} title="Software shapes">
          <Squares2X2Icon style={{ width: 13, height: 13 }} /> Palette
        </button>
        <div style={{ position: "relative" }}>
          <button data-testid="diagram-menu" aria-label="Board actions" onMouseDown={(e) => e.stopPropagation()} onClick={() => setMenuOpen((v) => !v)} style={{ ...pill, padding: "2px 5px" }}>
            <EllipsisHorizontalIcon style={{ width: 14, height: 14 }} />
          </button>
          {menuOpen && (
            <div role="menu" onMouseDown={(e) => e.stopPropagation()} style={{ position: "absolute", right: 0, top: "110%", zIndex: 20, background: "#181825", border: "1px solid #45475a", borderRadius: 6, padding: 4, minWidth: 200, boxShadow: "0 6px 18px #0008" }}>
              <button role="menuitem" data-testid="diagram-save-file" style={menuItem} onClick={() => void run(saveExcalidraw("Save board to file"))}>Save to file…</button>
              <button role="menuitem" data-testid="diagram-copy-png" style={menuItem} onClick={() => void run(copyPng)}>Copy as PNG</button>
              <button role="menuitem" data-testid="diagram-copy-excalidraw" style={menuItem} onClick={() => void run(copyExcalidraw)}>Copy as Excalidraw</button>
              <div style={{ padding: "5px 10px 2px", color: "#6c7086", fontSize: 11 }}>Export</div>
              <button role="menuitem" data-testid="diagram-export-svg" style={{ ...menuItem, paddingLeft: 18 }} onClick={() => void run(exportSvg)}>SVG</button>
              <button role="menuitem" data-testid="diagram-export-png" style={{ ...menuItem, paddingLeft: 18 }} onClick={() => void run(exportPng)}>PNG</button>
              <button role="menuitem" data-testid="diagram-export-excalidraw" style={{ ...menuItem, paddingLeft: 18 }} onClick={() => void run(saveExcalidraw("Export board to Excalidraw"))}>Excalidraw (.excalidraw)</button>
            </div>
          )}
        </div>
      </div>
      <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
        {activeId && boards && (
          <DiagramCanvas
            key={activeId}
            registryKey={`${tileId}:${activeId}`}
            initialScene={() => sceneFor(activeId)}
            initialSelection={selectOnOpen.get(activeId)}
            onSceneChange={(scene) => void saveScene(activeId, scene)}
            onViewChange={scheduleOverlay}
            onControls={(c) => {
              const boardId = activeId;
              if (c) controls.current.set(boardId, c);
              else controls.current.delete(boardId);
            }}
            onApi={(a) => {
              const boardId = activeId;
              // It opened with its waiting selection; that is used up.
              if (a) setSelectOnOpen((m) => (m.has(boardId) ? new Map([...m].filter(([id]) => id !== boardId)) : m));
              setCanvas((current) => (a ? { boardId, api: a } : current?.boardId === boardId ? null : current));
            }}
          />
        )}
        {paletteOpen && (
          <div data-testid="diagram-palette" style={{ position: "absolute", right: 8, top: 8, bottom: 8, width: 180, overflowY: "auto", zIndex: 10, background: "#181825", border: "1px solid #45475a", borderRadius: 6, padding: 6, fontSize: 12 }}>
            {KINDS.map((kind) => (
              <div key={kind} data-testid="diagram-palette-group" data-kind={kind}>
                <div style={{ color: "#89b4fa", fontWeight: 600, margin: "6px 4px 2px" }}>{kind}</div>
                {PALETTE.filter((p) => p.kind === kind).map((item) => (
                  <button
                    key={item.name}
                    data-testid="diagram-palette-item"
                    data-name={`${item.kind}: ${item.name}`}
                    onClick={() => void placePaletteItem(item)}
                    style={menuItem}
                    onMouseEnter={(e) => { e.currentTarget.style.background = "#313244"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                  >
                    {item.name}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
        {mermaid && (
          <div data-testid="diagram-mermaid-dialog" style={{ position: "absolute", left: "10%", right: "10%", top: 24, zIndex: 30, background: "#181825", border: "1px solid #45475a", borderRadius: 8, padding: 12, boxShadow: "0 8px 24px #000a" }}>
            <div style={{ color: "#cdd6f4", fontSize: 13, marginBottom: 6 }}>Import Mermaid — flowchart, sequence, class or state</div>
            <textarea
              data-testid="diagram-mermaid-input"
              autoFocus
              value={mermaid.text}
              onChange={(e) => setMermaid({ ...mermaid, text: e.target.value, error: null })}
              placeholder={"flowchart LR\n  A[Client] --> B[Server]"}
              style={{ width: "100%", boxSizing: "border-box", height: 140, background: "#11111b", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, font: "12px monospace", padding: 6 }}
            />
            {mermaid.error && <div data-testid="diagram-mermaid-error" style={{ color: "#f38ba8", fontSize: 12, whiteSpace: "pre-wrap", marginTop: 6 }}>{mermaid.error}</div>}
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 8 }}>
              <button onClick={() => setMermaid(null)} style={pill}>Cancel</button>
              <button data-testid="diagram-mermaid-import" disabled={mermaid.busy || !mermaid.text.trim()} onClick={() => void importMermaid()} style={{ ...pill, borderColor: "#cba6f7" }}>
                {mermaid.busy ? "Importing…" : "Import"}
              </button>
            </div>
          </div>
        )}
        {overlay && overlay.boardId === activeId && overlay.placeholders.map((p) => {
          const g = generations.get(p.id);
          const state = cancelling.has(p.id) ? "cancelling" : g ? g.status : "missing";
          const failed = state === "failed" || state === "missing";
          const button: React.CSSProperties = { ...pill, pointerEvents: "auto", padding: "1px 6px", fontSize: 11 };
          return (
            <div
              key={p.id}
              data-testid="prompt-image-placeholder"
              data-addition-id={p.id}
              data-state={state}
              style={{ position: "absolute", left: p.left, top: p.top, width: p.width, height: p.height, zIndex: 5, pointerEvents: "none", boxSizing: "border-box", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6, padding: 8, overflow: "hidden", borderRadius: 4, border: failed ? "2px dashed #e03131" : "none", background: failed ? "#ffe3e3cc" : "transparent", color: failed ? "#c92a2a" : "#495057", fontSize: 12, textAlign: "center" }}
            >
              {state === "running" || state === "pending" || state === "ready" || state === "cancelling" ? (
                <>
                  <span data-testid="prompt-image-status" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <SparklesIcon style={{ width: 14, height: 14 }} />
                    {state === "running" ? `Generating… ${formatElapsed(now - (g?.payload.startedAt ?? now))}` : state === "pending" ? "Waiting to start…" : state === "cancelling" ? "Cancelling…" : "Placing…"}
                  </span>
                  {(state === "running" || state === "pending") && <button data-testid="prompt-image-cancel" onClick={() => stopGeneration(p.id, "cancel")} style={button}>Cancel</button>}
                </>
              ) : (
                <>
                  <span data-testid="prompt-image-error" style={{ maxWidth: "100%", overflowWrap: "anywhere" }}>{g?.error ?? "This generation is gone."}</span>
                  <span style={{ display: "flex", gap: 6 }}>
                    {g && <button data-testid="prompt-image-retry" onClick={() => retryGeneration(p.id)} style={button}>Retry</button>}
                    <button data-testid="prompt-image-dismiss" onClick={() => stopGeneration(p.id, "dismiss")} style={button}>Dismiss</button>
                  </span>
                </>
              )}
            </div>
          );
        })}
        {overlay && overlay.boardId === activeId && overlay.image?.meta && !promptDialog && (
          <div data-testid="prompt-image-strip" style={{ position: "absolute", left: "50%", transform: "translateX(-50%)", bottom: 12, zIndex: 20, display: "flex", alignItems: "center", gap: 8, maxWidth: "70%", padding: "4px 8px", borderRadius: 6, background: "#181825", border: "1px solid #45475a", color: "#cdd6f4", fontSize: 12 }}>
            <SparklesIcon style={{ width: 13, height: 13, flexShrink: 0 }} />
            <span data-testid="prompt-image-strip-text" title={overlay.image.meta.sentPrompt ? `Sent to the image tool: ${overlay.image.meta.sentPrompt}` : undefined} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              Prompt image: {overlay.image.meta.prompt}
            </span>
            <button data-testid="prompt-image-copy" onClick={() => void writeTextToClipboard(overlay.image!.meta!.prompt).then(() => setNotice({ kind: "ok", text: "Prompt copied" }), (e) => setNotice({ kind: "error", text: errorText(e) }))} style={{ ...pill, flexShrink: 0 }}>
              Copy prompt
            </button>
            <button data-testid="prompt-image-regenerate" onClick={() => openPromptDialog({ prompt: overlay.image!.meta!.prompt, shape: overlay.image!.meta!.shape, quality: overlay.image!.meta!.quality })} style={{ ...pill, flexShrink: 0 }}>
              Regenerate
            </button>
          </div>
        )}
        {promptDialog && (
          <PromptImageDialog
            initial={promptDialog.initial}
            referenceAvailable={promptDialog.reference !== null}
            onCancel={() => setPromptDialog(null)}
            onGenerate={generate}
          />
        )}
        {notice && (
          <div data-testid="diagram-notice" data-kind={notice.kind} onClick={() => setNotice(null)} style={{ position: "absolute", left: 8, bottom: 8, zIndex: 25, maxWidth: "80%", padding: "4px 8px", borderRadius: 4, fontSize: 12, background: "#181825", border: `1px solid ${notice.kind === "ok" ? "#a6e3a1" : "#f38ba8"}`, color: notice.kind === "ok" ? "#a6e3a1" : "#f38ba8", cursor: "pointer" }}>
            {notice.text}
          </div>
        )}
      </div>
    </div>
  );
}
