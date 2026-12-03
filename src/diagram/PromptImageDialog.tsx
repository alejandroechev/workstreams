/**
 * The Prompt image dialog (ADR 048): a prompt, a shape, a quality, and, with exactly one
 * image selected, the option to edit that image. Generate closes it at once;
 * the image is made in the background.
 */
import { useState } from "react";
import { SparklesIcon } from "@heroicons/react/24/outline";
import { QUALITIES, SHAPES, shapeLabel } from "./prompt-image";
import type { PromptImageQuality, PromptImageShape } from "./types";

export interface PromptImageDialogProps {
  /** Pre-filled values (Regenerate), or null for a blank request. */
  initial: { prompt: string; shape: PromptImageShape; quality?: PromptImageQuality } | null;
  /** Exactly one image is selected, so it can be the reference. */
  referenceAvailable: boolean;
  onCancel: () => void;
  onGenerate: (prompt: string, shape: PromptImageShape, useReference: boolean, quality: PromptImageQuality) => void;
}

const pill: React.CSSProperties = { display: "flex", alignItems: "center", gap: 4, padding: "2px 8px", borderRadius: 4, border: "1px solid #45475a", background: "#313244", color: "#cdd6f4", fontSize: 12, cursor: "pointer" };

export function PromptImageDialog({ initial, referenceAvailable, onCancel, onGenerate }: PromptImageDialogProps) {
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [shape, setShape] = useState<PromptImageShape>(initial?.shape ?? "square");
  const [quality, setQuality] = useState<PromptImageQuality>(initial?.quality ?? "auto");
  const [useReference, setUseReference] = useState(false);
  const ready = prompt.trim().length > 0;
  const generate = () => {
    if (ready) onGenerate(prompt, shape, referenceAvailable && useReference, quality);
  };
  return (
    <div data-testid="prompt-image-dialog" role="dialog" aria-label="Prompt image" style={{ position: "absolute", left: "10%", right: "10%", top: 24, zIndex: 30, background: "#181825", border: "1px solid #45475a", borderRadius: 8, padding: 12, boxShadow: "0 8px 24px #000a" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, color: "#cdd6f4", fontSize: 13, marginBottom: 6 }}>
        <SparklesIcon style={{ width: 14, height: 14 }} /> Prompt image — generated with Copilot (GPT Image)
      </div>
      <textarea
        data-testid="prompt-image-input"
        autoFocus
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) generate();
        }}
        placeholder="Describe the image…"
        style={{ width: "100%", boxSizing: "border-box", height: 90, background: "#11111b", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, font: "12px sans-serif", padding: 6 }}
      />
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, fontSize: 12, color: "#a6adc8" }}>
        Shape
        {SHAPES.map((s) => (
          <button key={s} data-testid="prompt-image-shape" data-shape={s} aria-pressed={shape === s} onClick={() => setShape(s)} style={{ ...pill, borderColor: shape === s ? "#cba6f7" : "#45475a", background: shape === s ? "#45475a" : "#313244" }}>
            {shapeLabel(s)}
          </button>
        ))}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, fontSize: 12, color: "#a6adc8" }} title="Higher quality takes longer. Auto lets the image tool choose.">
        Quality
        {QUALITIES.map((q) => (
          <button key={q} data-testid="prompt-image-quality" data-quality={q} aria-pressed={quality === q} onClick={() => setQuality(q)} style={{ ...pill, borderColor: quality === q ? "#cba6f7" : "#45475a", background: quality === q ? "#45475a" : "#313244" }}>
            {shapeLabel(q)}
          </button>
        ))}
      </div>
      {referenceAvailable && (
        <label style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, fontSize: 12, color: "#cdd6f4" }}>
          <input data-testid="prompt-image-reference" type="checkbox" checked={useReference} onChange={(e) => setUseReference(e.target.checked)} />
          Use selected image as reference
        </label>
      )}
      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", alignItems: "center", marginTop: 8 }}>
        <span style={{ flex: 1, fontSize: 11, color: "#6c7086" }}>
          Runs a headless Copilot turn (about 30–60 s). You can keep working; the image is added to this board when ready.
        </span>
        <button data-testid="prompt-image-dialog-cancel" onClick={onCancel} style={pill}>Cancel</button>
        <button data-testid="prompt-image-generate" disabled={!ready} onClick={generate} style={{ ...pill, borderColor: "#cba6f7", opacity: ready ? 1 : 0.5, cursor: ready ? "pointer" : "default" }}>
          Generate
        </button>
      </div>
    </div>
  );
}
