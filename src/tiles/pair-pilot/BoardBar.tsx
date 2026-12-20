/**
 * The bar over a design board (ADR 062): its type, and Export… — a Notes
 * board as Markdown, a Sketch board as .excalidraw, .svg or .png, into a
 * workspace folder (default design/). The export is a normal file change.
 */
import { useState } from "react";
import { ArrowDownTrayIcon, DocumentTextIcon, PaintBrushIcon } from "@heroicons/react/24/outline";
import { exportFormats, type BoardType } from "../../domain/pair-pilot/boards";

type Format = "md" | "excalidraw" | "svg" | "png";
const LABELS: Record<Format, string> = { md: "Markdown (.md)", excalidraw: "Excalidraw (.excalidraw)", svg: "SVG (.svg)", png: "PNG (.png)" };
const btn: React.CSSProperties = { background: "#313244", border: "1px solid #45475a", borderRadius: 4, color: "#cdd6f4", cursor: "pointer", fontSize: 11, padding: "1px 8px", display: "inline-flex", alignItems: "center", gap: 4 };
const small = { width: 12, height: 12, flexShrink: 0 } as const;

export function BoardBar({ type, canExport, notice = null, onExport }: { type: BoardType; canExport: boolean; notice?: string | null; onExport(format: Format, folder: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> }) {
  const formats = exportFormats(type);
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<Format>(formats[0]!);
  const [folder, setFolder] = useState("design");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const chosen = formats.includes(format) ? format : formats[0]!;
  const go = async () => {
    setBusy(true);
    try {
      const out = await onExport(chosen, folder.trim() || "design");
      setResult(out.ok ? { ok: true, text: `Exported to ${out.path}` } : { ok: false, text: out.error });
      if (out.ok) setOpen(false);
    } finally {
      setBusy(false);
    }
  };
  const Icon = type === "notes" ? DocumentTextIcon : PaintBrushIcon;
  return (
    <div data-testid="pp-board-bar" data-pp-keep-focus style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "3px 10px", background: "#181825", borderBottom: "1px solid #313244", fontSize: 11, color: "#a6adc8", flexShrink: 0 }}>
      <Icon style={small} />
      <span data-testid="pp-board-type">{type === "notes" ? "Notes board" : "Sketch board"}</span>
      {notice && (
        <span data-testid="pp-board-notice" style={{ color: "#fab387" }}>
          {notice}
        </span>
      )}
      {result && (
        <span data-testid="pp-export-result" style={{ color: result.ok ? "#a6e3a1" : "#f38ba8" }}>
          {result.text}
        </span>
      )}
      {canExport && (
        <button data-testid="pp-board-export" style={{ ...btn, marginLeft: "auto" }} onClick={() => { setOpen((o) => !o); setResult(null); }}>
          <ArrowDownTrayIcon style={small} /> Export…
        </button>
      )}
      {canExport && open && (
        <form data-testid="pp-export-form" onSubmit={(e) => { e.preventDefault(); void go(); }} style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", justifyContent: "flex-end" }}>
          <select data-testid="pp-export-format" aria-label="Format" value={chosen} onChange={(e) => setFormat(e.target.value as Format)} style={{ background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, fontSize: 11 }}>
            {formats.map((f) => (
              <option key={f} value={f}>
                {LABELS[f]}
              </option>
            ))}
          </select>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            into
            <input data-testid="pp-export-folder" aria-label="Folder" value={folder} onChange={(e) => setFolder(e.target.value)} style={{ width: 110, background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, fontSize: 11, padding: "1px 4px" }} />
          </label>
          <button type="submit" data-testid="pp-export-go" disabled={busy} style={{ ...btn, background: "#89b4fa", color: "#11111b" }} onClick={(e) => { e.preventDefault(); void go(); }}>
            Export
          </button>
          <button type="button" style={btn} onClick={() => setOpen(false)}>
            Cancel
          </button>
        </form>
      )}
    </div>
  );
}
