import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadExcalidraw, mermaidToScene } = vi.hoisted(() => ({ loadExcalidraw: vi.fn(), mermaidToScene: vi.fn() }));
vi.mock("../../../diagram/excalidraw-loader", () => ({ loadExcalidraw, mermaidToScene }));

import { renderBoard } from "../board-render";

const scene = JSON.stringify({ type: "excalidraw", version: 2, source: "t", elements: [{ id: "a", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, { id: "gone", type: "rectangle", x: 0, y: 0, width: 1, height: 1, isDeleted: true }], appState: {}, files: { f: { id: "f" } } });

describe("renderBoard (ADR 062): what only the canvas can render, lazily", () => {
  beforeEach(() => {
    loadExcalidraw.mockReset();
    mermaidToScene.mockReset();
  });

  it("converts Mermaid into elements and files, as the Diagram tile does", async () => {
    mermaidToScene.mockResolvedValue({ elements: [{ id: "m" }], files: { x: 1 } });
    expect(await renderBoard({ kind: "mermaid", source: "flowchart TD\nA-->B" })).toEqual({ ok: true, data: JSON.stringify({ elements: [{ id: "m" }], files: { x: 1 } }) });
    mermaidToScene.mockRejectedValue(new Error("Parse error on line 2"));
    expect(await renderBoard({ kind: "mermaid", source: "x" })).toEqual({ ok: false, error: "Parse error on line 2" });
  });

  it("renders a scene as SVG markup or PNG (base64), live elements only, on white", async () => {
    const exportToSvg = vi.fn(async () => ({ outerHTML: "<svg>x</svg>" }));
    const exportToBlob = vi.fn(async () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }));
    loadExcalidraw.mockResolvedValue({ exportToSvg, exportToBlob, restoreElements: (els: unknown[]) => els });
    expect(await renderBoard({ kind: "svg", scene })).toEqual({ ok: true, data: "<svg>x</svg>" });
    const svgArgs = (exportToSvg.mock.calls[0] as unknown as [{ elements: Array<{ id: string }>; appState: { viewBackgroundColor: string }; files: unknown }])[0];
    expect(svgArgs.elements.map((e) => e.id)).toEqual(["a"]);
    expect(svgArgs.appState.viewBackgroundColor).toBe("#ffffff");
    expect(svgArgs.files).toEqual({ f: { id: "f" } });
    const png = await renderBoard({ kind: "png", scene });
    expect(png).toEqual({ ok: true, data: btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47)) });
    loadExcalidraw.mockRejectedValue(new Error("chunk failed"));
    expect(await renderBoard({ kind: "png", scene })).toEqual({ ok: false, error: "chunk failed" });
  });
});
