/**
 * A Notes board's live preview (ADR 062): its Markdown rendered with the
 * app's Markdown view (```mermaid blocks drawn as diagrams), refreshed at
 * most every {@link PREVIEW_MS} while the agent or I type.
 */
import { useEffect, useRef, useState } from "react";
import { MarkdownView } from "../../ui/MarkdownView";

export const PREVIEW_MS = 150;

export function NotesPreview({ markdown }: { markdown: string }) {
  const [shown, setShown] = useState(markdown);
  const latest = useRef(markdown);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    latest.current = markdown;
    if (markdown === shown || timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setShown(latest.current);
    }, PREVIEW_MS);
  }, [markdown, shown]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <div data-testid="pp-board-preview" data-pp-keep-focus style={{ flex: 1, minWidth: 0, overflow: "auto", borderLeft: "1px solid #313244", padding: "8px 14px", background: "#1e1e2e" }}>
      <MarkdownView baseFontSize={13}>{shown}</MarkdownView>
    </div>
  );
}
