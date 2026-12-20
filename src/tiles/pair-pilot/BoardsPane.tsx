/**
 * The Boards pane (ADR 062, ported from Kaksin): the workspace folder's
 * design boards in the right rail — New board (Notes or Sketch, and a name),
 * each board to open, rename or delete (only the navigator renames or
 * deletes). Presentational: the tile owns the boards and what each action does.
 */
import { useState } from "react";
import { CheckIcon, DocumentTextIcon, PaintBrushIcon, PencilIcon, PlusIcon, TrashIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { boardNameProblem, boardPath, type BoardMeta, type BoardType } from "../../domain/pair-pilot/boards";

export interface BoardsPaneProps {
  boards: readonly BoardMeta[];
  /** The board shown (its path), if any. */
  current: string | null;
  onOpen(path: string): void;
  onCreate(name: string, type: BoardType): Promise<void>;
  onRename(path: string, to: string): Promise<void>;
  onDelete(path: string): Promise<void>;
}

const btn: React.CSSProperties = { background: "#313244", border: "1px solid #45475a", borderRadius: 4, color: "#cdd6f4", cursor: "pointer", fontSize: 11, padding: "2px 8px", display: "inline-flex", alignItems: "center", gap: 4 };
const iconBtn: React.CSSProperties = { background: "transparent", border: "none", color: "#7f849c", cursor: "pointer", padding: 2, display: "inline-flex" };
const small = { width: 13, height: 13, flexShrink: 0 } as const;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function BoardsPane(p: BoardsPaneProps) {
  const [form, setForm] = useState(false);
  const [type, setType] = useState<BoardType>("notes");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameTo, setRenameTo] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);

  const create = async () => {
    const problem = boardNameProblem(name);
    if (problem) return setError(problem);
    try {
      await p.onCreate(name.trim(), type);
      setForm(false);
      setName("");
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  };
  const rename = async (path: string) => {
    const problem = boardNameProblem(renameTo);
    if (problem) return setError(problem);
    try {
      await p.onRename(path, renameTo.trim());
      setRenaming(null);
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  };
  const remove = async (path: string) => {
    try {
      await p.onDelete(path);
      setDeleting(null);
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  };

  return (
    <div data-testid="pp-boards" style={{ display: "flex", flexDirection: "column", gap: 6, padding: 8, minHeight: 0, overflow: "auto", fontSize: 12, color: "#cdd6f4" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontWeight: 600 }}>Boards</span>
        <button data-testid="pp-board-new" style={{ ...btn, marginLeft: "auto" }} onClick={() => { setForm((f) => !f); setError(null); }}>
          <PlusIcon style={small} /> New board
        </button>
      </div>
      {form && (
        <form data-testid="pp-board-form" onSubmit={(e) => { e.preventDefault(); void create(); }} style={{ display: "flex", flexDirection: "column", gap: 6, padding: 6, border: "1px solid #313244", borderRadius: 4 }}>
          <div role="group" aria-label="Board type" style={{ display: "flex", gap: 4 }}>
            {(["notes", "sketch"] as const).map((t) => (
              <button key={t} type="button" data-testid={`pp-board-type-${t}`} aria-pressed={type === t} onClick={() => setType(t)} style={{ ...btn, background: type === t ? "#45475a" : "#313244" }}>
                {t === "notes" ? <DocumentTextIcon style={small} /> : <PaintBrushIcon style={small} />}
                {t === "notes" ? "Notes" : "Sketch"}
              </button>
            ))}
          </div>
          <input data-testid="pp-board-name" aria-label="Board name" placeholder="Name" value={name} autoFocus onChange={(e) => setName(e.target.value)} style={{ background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: "3px 6px", fontSize: 12 }} />
          <div style={{ display: "flex", gap: 6 }}>
            <button type="submit" data-testid="pp-board-create" style={{ ...btn, background: "#89b4fa", color: "#11111b" }} onClick={(e) => { e.preventDefault(); void create(); }}>
              Create
            </button>
            <button type="button" style={btn} onClick={() => { setForm(false); setError(null); }}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && (
        <div data-testid="pp-boards-error" style={{ color: "#f38ba8", fontSize: 11 }}>
          {error}
        </div>
      )}
      {p.boards.length === 0 ? (
        <span data-testid="pp-boards-empty" style={{ color: "#6c7086", fontSize: 11 }}>
          No boards yet. Notes and sketches you or the agent make show here.
        </span>
      ) : (
        <div role="list" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          {p.boards.map((b) => {
            const path = boardPath(b.name);
            const current = p.current === path;
            const Icon = b.type === "notes" ? DocumentTextIcon : PaintBrushIcon;
            return (
              <div key={b.id} role="listitem" data-testid="pp-board-row" data-name={b.name} data-type={b.type} data-path={path} aria-current={current} style={{ display: "flex", alignItems: "center", gap: 4, borderRadius: 4, padding: "2px 4px", background: current ? "#313244" : "transparent" }}>
                {renaming === path ? (
                  <input
                    data-testid="pp-board-rename-input"
                    aria-label={`Rename ${b.name}`}
                    autoFocus
                    value={renameTo}
                    onChange={(e) => setRenameTo(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void rename(path);
                      if (e.key === "Escape") setRenaming(null);
                    }}
                    style={{ flex: 1, minWidth: 0, background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: "1px 4px", fontSize: 12 }}
                  />
                ) : (
                  <button data-testid="pp-board-open" title={`Open the ${b.type === "notes" ? "Notes" : "Sketch"} board "${b.name}"`} onClick={() => p.onOpen(path)} style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 6, background: "transparent", border: "none", color: "#cdd6f4", cursor: "pointer", textAlign: "left", padding: 0, fontSize: 12 }}>
                    <Icon style={small} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{b.name}</span>
                    <span style={{ color: "#6c7086", fontSize: 10 }}>{b.type === "notes" ? "Notes" : "Sketch"}</span>
                  </button>
                )}
                {deleting === path ? (
                  <>
                    <button data-testid="pp-board-delete-confirm" aria-label={`Delete ${b.name}`} title="Delete it — this can't be undone" onClick={() => void remove(path)} style={{ ...btn, color: "#f38ba8", padding: "0 6px" }}>
                      <CheckIcon style={small} /> Delete
                    </button>
                    <button aria-label="Keep it" title="Keep it" onClick={() => setDeleting(null)} style={iconBtn}>
                      <XMarkIcon style={small} />
                    </button>
                  </>
                ) : (
                  <>
                    <button data-testid="pp-board-rename" aria-label={`Rename ${b.name}`} title="Rename" onClick={() => { setRenaming(path); setRenameTo(b.name); setError(null); }} style={iconBtn}>
                      <PencilIcon style={small} />
                    </button>
                    <button data-testid="pp-board-delete" aria-label={`Delete ${b.name}`} title="Delete" onClick={() => setDeleting(path)} style={iconBtn}>
                      <TrashIcon style={small} />
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
