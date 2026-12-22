// @test-skip: shared styles and a dialog frame, covered by the dialogs' own tests
import { useEffect, type CSSProperties, type ReactNode } from "react";
import { tagColor, type Tag } from "../domain/topics";

export const colors = { text: "#cdd6f4", dim: "#a6adc8", faint: "#6c7086", line: "#313244", edge: "#45475a", base: "#1e1e2e", mantle: "#181825", blue: "#89b4fa", red: "#f38ba8", yellow: "#f9e2af" };

export const fieldStyle: CSSProperties = {
  width: "100%", boxSizing: "border-box", background: "#11111b", border: `1px solid ${colors.edge}`, borderRadius: 4,
  color: colors.text, font: "inherit", fontSize: 12, padding: "6px 8px",
};
export const labelStyle: CSSProperties = { display: "block", fontSize: 11, color: colors.dim, margin: "12px 0 4px" };
const buttonStyle: CSSProperties = {
  background: "transparent", border: `1px solid ${colors.edge}`, color: colors.text, borderRadius: 4, padding: "4px 12px",
  cursor: "pointer", font: "inherit", fontSize: 12,
};

export function Button({ primary, danger, small, style, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean; danger?: boolean; small?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      style={{
        ...buttonStyle,
        ...(primary ? { background: colors.blue, borderColor: colors.blue, color: "#11111b", fontWeight: 600 } : {}),
        ...(danger ? { color: colors.red, borderColor: colors.red } : {}),
        ...(small ? { padding: "1px 8px", fontSize: 11 } : {}),
        ...(props.disabled ? { opacity: 0.5, cursor: "default" } : {}),
        ...style,
      }}
    />
  );
}

export function Dialog({ title, testId, onCancel, children }: { title: string; testId: string; onCancel: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCancel(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", zIndex: 2000, display: "flex", alignItems: "center", justifyContent: "center" }}
    >
      <div style={{ background: colors.base, border: `1px solid ${colors.edge}`, borderRadius: 6, padding: 20, width: 480, maxWidth: "92vw", maxHeight: "88vh", overflowY: "auto", color: colors.text, boxShadow: "0 6px 30px rgba(0,0,0,0.6)" }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{title}</div>
        {children}
      </div>
    </div>
  );
}

export function TagLabel({ tag, onRemove }: { tag: Tag; onRemove?: () => void }) {
  const color = tagColor(tag.id);
  return (
    <span data-testid={`tag-${tag.id}`} style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0, border: `1px solid ${color}66`, color, borderRadius: 8, padding: "0 6px", fontSize: 9, lineHeight: "14px", whiteSpace: "nowrap" }}>
      {tag.name}
      {onRemove && (
        <button type="button" aria-label={`Remove tag ${tag.name}`} onClick={onRemove} style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", padding: 0, font: "inherit" }}>×</button>
      )}
    </span>
  );
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
