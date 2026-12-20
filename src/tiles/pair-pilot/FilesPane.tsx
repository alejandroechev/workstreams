/**
 * The Files pane (ADR 061, ported from Kaksin's file explorer): the workspace
 * as a tree in the right rail — folders first, then files, alphabetically;
 * folders closed except the way to the shown file, which is highlighted and
 * scrolled into view; Recent files on top. The search filters by name and
 * path (↑/↓ move, Enter opens, Esc clears and then hands the focus back); at
 * the wheel it offers "Create <path>". Presentational: the tile owns which
 * folders are open, what opening a file means, and the focus requests.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, DocumentIcon, ExclamationTriangleIcon, FolderIcon, MagnifyingGlassIcon, PencilIcon, PlusIcon } from "@heroicons/react/24/outline";
import { createCandidate, explorerRows, type ExplorerRow, type FileMarker } from "../../domain/pair-pilot/view";
import { NAVIGATOR_COLOR } from "./FileHeader";

export interface FilesPaneProps {
  /** The workspace's files and the agent's files mid-work, with their markers. */
  files: ReadonlyArray<{ path: string; marker: FileMarker }>;
  /** Files opened by you or worked on by the agent, newest first. */
  recent: readonly string[];
  /** The file the editor shows. */
  current: string | null;
  expanded: ReadonlySet<string>;
  /** Folders on the way to the shown file closed by hand. */
  collapsed: ReadonlySet<string>;
  onToggleDir(path: string, open: boolean): void;
  onOpen(path: string): void;
  /** While driving (ADR 055): create a file the search names. */
  onCreate?(path: string): void;
  /** Esc with an empty search: the focus goes back (to the ask box). */
  onEscape(): void;
  /** A focus request (⌘P / Ctrl+P, Open file…): checked on mount and whenever this changes. */
  focusSignal: number;
  /** Whether a focus request is pending (and consumes it). */
  takeFocus(): boolean;
}

const pickable = (r: ExplorerRow) => r.kind === "file" || r.kind === "create";
const small = { width: 12, height: 12, flexShrink: 0 } as const;

export function FilesPane(p: FilesPaneProps) {
  const { recent, expanded, collapsed, current, takeFocus, focusSignal } = p;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const input = useRef<HTMLInputElement | null>(null);
  const tree = useRef<HTMLDivElement | null>(null);
  const paths = useMemo(() => p.files.map((f) => f.path), [p.files]);
  const markers = useMemo(() => new Map(p.files.map((f) => [f.path, f.marker])), [p.files]);
  const create = p.onCreate ? createCandidate(query, paths) : null;
  const rows = useMemo(
    () => explorerRows({ files: paths, recent, query, expanded, collapsed, current, create }),
    [paths, recent, query, expanded, collapsed, current, create],
  );
  const picks = rows.filter(pickable);
  const searching = query.trim() !== "";
  const active = Math.max(0, Math.min(selected, picks.length - 1));

  // A focus request starts a new search.
  useEffect(() => {
    if (!takeFocus()) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the request comes from outside (⌘P, Open file…)
    setQuery("");
    setSelected(0);
    input.current?.focus();
  }, [focusSignal, takeFocus]);

  // The selected match while searching, else the shown file, stays in view.
  useEffect(() => {
    const el = tree.current?.querySelector<HTMLElement>(searching ? '[data-selected="true"]' : '[data-current="true"]');
    el?.scrollIntoView?.({ block: "nearest" });
  }, [searching, active, current, rows.length]);

  const open = (r: ExplorerRow) => {
    if (r.kind === "create") p.onCreate?.(r.path);
    else if (r.kind === "file") p.onOpen(r.path);
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!searching || !picks.length) return;
      setSelected((active + (e.key === "ArrowDown" ? 1 : -1) + picks.length) % picks.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const r = picks[active];
      if (r) open(r);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (query) {
        setQuery("");
        setSelected(0);
      } else p.onEscape();
    }
  };

  let pick = -1;
  return (
    <div data-testid="pp-files" style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 0, flex: 1, paddingBottom: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, margin: "0 8px", padding: "3px 6px", border: "1px solid #45475a", borderRadius: 4, background: "#1e1e2e" }}>
        <MagnifyingGlassIcon style={{ width: 13, height: 13, color: "#7f849c", flexShrink: 0 }} />
        <input
          ref={input}
          data-testid="pp-files-search"
          aria-label="Search files"
          placeholder="Search files… (Enter opens, ↑/↓, Esc)"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected(0);
          }}
          onKeyDown={onKeyDown}
          style={{ flex: 1, minWidth: 0, background: "transparent", border: "none", outline: "none", color: "#cdd6f4", fontSize: 12 }}
        />
      </div>
      <div ref={tree} role="tree" aria-label="Workspace files" style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column" }}>
        {rows.length === 0 && (
          <div data-testid="pp-files-empty" style={{ color: "#6c7086", fontSize: 11, padding: "6px 12px" }}>
            {searching ? "No matching files" : "No files yet"}
          </div>
        )}
        {rows.map((r, i) => {
          if (r.kind === "group") {
            return (
              <div key={`g${i}`} data-testid="pp-files-group" style={{ color: "#6c7086", fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase", padding: "6px 10px 2px" }}>
                {r.name}
              </div>
            );
          }
          if (pickable(r)) pick++;
          const isSelected = searching && pickable(r) && pick === active;
          const marker = r.kind === "file" ? markers.get(r.path) ?? null : null;
          return (
            <button
              key={`${r.kind}:${r.recent ? "recent:" : ""}${r.path}`}
              type="button"
              role="treeitem"
              data-testid="pp-files-row"
              data-kind={r.kind}
              data-path={r.path}
              data-current={r.current ? "true" : undefined}
              data-selected={isSelected ? "true" : undefined}
              data-recent={r.recent ? "true" : undefined}
              aria-expanded={r.kind === "dir" ? !!r.open : undefined}
              title={r.path}
              onClick={() => {
                if (r.kind === "dir") {
                  if (!searching) p.onToggleDir(r.path, !r.open);
                } else open(r);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                width: "100%",
                flexShrink: 0,
                textAlign: "left",
                border: "none",
                padding: `3px 8px 3px ${8 + r.depth * 14}px`,
                background: isSelected ? "#89b4fa2e" : r.current ? "#7c5cff29" : "transparent",
                boxShadow: r.current ? "inset 3px 0 0 #89b4fa" : undefined,
                color: r.kind === "create" ? NAVIGATOR_COLOR : "#cdd6f4",
                cursor: "pointer",
                fontSize: 11.5,
                fontFamily: "ui-monospace, monospace",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {r.kind === "dir" ? (
                <>
                  {r.open ? <ChevronDownIcon style={{ ...small, color: "#7f849c" }} /> : <ChevronRightIcon style={{ ...small, color: "#7f849c" }} />}
                  <FolderIcon style={{ ...small, color: "#89b4fa" }} />
                </>
              ) : r.kind === "create" ? (
                <PlusIcon style={small} />
              ) : marker === "typing" ? (
                <PencilIcon aria-label="typing" style={{ ...small, color: "#89b4fa" }} />
              ) : marker === "unfinished" ? (
                <ExclamationTriangleIcon aria-label="unfinished" style={{ ...small, color: "#f9e2af" }} />
              ) : (
                <DocumentIcon style={{ ...small, color: "#7f849c" }} />
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{r.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
