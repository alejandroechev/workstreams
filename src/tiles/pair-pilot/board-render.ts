/**
 * What only the tile can render for the agent's board tools (ADR 062):
 * Mermaid as Excalidraw elements (the Diagram tile's conversion), and a
 * scene as SVG or PNG (Excalidraw's export). Excalidraw loads only when one
 * of these is asked for, as when a Sketch board is shown.
 */
import { loadExcalidraw, mermaidToScene } from "../../diagram/excalidraw-loader";
import type { RenderReply, RenderRequest } from "../../domain/pair-pilot/tool-host";
import { parseScene } from "../../domain/pair-pilot/sketch";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function renderBoard(req: RenderRequest): Promise<RenderReply> {
  try {
    if (req.kind === "mermaid") {
      const scene = await mermaidToScene(req.source);
      return { ok: true, data: JSON.stringify({ elements: scene.elements, files: scene.files }) };
    }
    const ex = await loadExcalidraw();
    const s = parseScene(req.scene);
    const elements = (ex.restoreElements as unknown as (els: unknown[], local: null, opts: object) => Array<{ isDeleted?: boolean }>)(s.elements, null, { refreshDimensions: false, repairBindings: true }).filter((e) => !e.isDeleted);
    const appState = { exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false };
    const files = (s.files ?? {}) as never;
    if (req.kind === "svg") {
      const svg = await ex.exportToSvg({ elements: elements as never, appState, files });
      return { ok: true, data: svg.outerHTML };
    }
    const blob = await ex.exportToBlob({ elements: elements as never, appState, files, mimeType: "image/png" });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { ok: true, data: btoa(bin) };
  } catch (e) {
    return { ok: false, error: message(e) };
  }
}
