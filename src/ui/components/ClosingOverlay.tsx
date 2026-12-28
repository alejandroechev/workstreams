import type { ClosingProgress } from "../useAppClosing";

/** Covers the app while it closes, with how many sessions are left to stop. */
export default function ClosingOverlay({ progress }: { progress: ClosingProgress | null }) {
  if (!progress) return null;
  const { closed, total } = progress;
  return (
    <div
      data-testid="closing-overlay"
      role="status"
      aria-live="polite"
      style={{ position: "fixed", inset: 0, zIndex: 3000, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, background: "rgba(17,17,27,0.85)", color: "#cdd6f4", fontSize: 13 }}
    >
      <span aria-hidden style={{ width: 22, height: 22, borderRadius: "50%", border: "3px solid #45475a", borderTopColor: "#89b4fa", animation: "ws-spin 0.9s linear infinite" }} />
      <span style={{ fontWeight: 600 }}>Closing Workstreams…</span>
      <span style={{ color: "#a6adc8", fontSize: 11 }}>
        {total === 0 ? "Stopping what is running" : closed < total ? `Stopped ${closed} of ${total} sessions` : "Finishing"}
      </span>
    </div>
  );
}
