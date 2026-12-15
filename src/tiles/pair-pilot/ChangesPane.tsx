/**
 * The Changes pane (ADR 054): the main navigation of a pairing. The agent's
 * edits grouped by file, with +/− totals; inside each file its edits in
 * order (title, time, +/−). The edit at the playhead is highlighted with a
 * small diff; clicking an edit plays from the start of that chapter.
 */
import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { formatClock, type Chapter } from "../../domain/pair-pilot/timeline";
import { miniDiff } from "../../domain/pair-pilot/view";

/** The edits grouped by file, in the order files were first edited, with their totals. */
export function groupByFile(chapters: readonly Chapter[]): Array<{ file: string; chapters: Chapter[]; added: number; removed: number }> {
  const groups = new Map<string, Chapter[]>();
  for (const c of chapters) {
    const list = groups.get(c.file);
    if (list) list.push(c);
    else groups.set(c.file, [c]);
  }
  return [...groups].map(([file, list]) => ({
    file,
    chapters: list,
    added: list.reduce((n, c) => n + c.added, 0),
    removed: list.reduce((n, c) => n + c.removed, 0),
  }));
}

const SIGN_COLORS = { "+": "#a6e3a1", "~": "#f9e2af", "−": "#f38ba8" } as const;

export function ChangesPane({ chapters, current, onChapter }: { chapters: readonly Chapter[]; current: number | null; onChapter(index: number): void }) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const groups = groupByFile(chapters);
  return (
    <div data-testid="pp-changes" style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
      <div data-testid="pp-changes-summary" style={{ padding: "0 8px 4px", color: "#7f849c", fontSize: 10 }}>
        {chapters.length} edit{chapters.length === 1 ? "" : "s"} · {groups.length} file{groups.length === 1 ? "" : "s"}
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: "0 4px 8px" }}>
        {chapters.length === 0 && <div style={{ color: "#6c7086", fontSize: 11, padding: 6 }}>The agent&apos;s edits show here, grouped by file.</div>}
        {groups.map((g) => {
          const closed = collapsed[g.file] === true;
          return (
            <div key={g.file} data-testid="pp-changes-file" data-file={g.file} style={{ marginBottom: 6 }}>
              <button
                data-testid="pp-changes-file-toggle"
                aria-expanded={!closed}
                onClick={() => setCollapsed((c) => ({ ...c, [g.file]: !closed }))}
                style={{ display: "flex", width: "100%", alignItems: "center", gap: 4, border: "none", background: "transparent", color: "#cdd6f4", cursor: "pointer", padding: "3px 4px", fontFamily: "ui-monospace, monospace", fontSize: 11, textAlign: "left" }}
              >
                {closed ? <ChevronRightIcon style={{ width: 11, height: 11 }} /> : <ChevronDownIcon style={{ width: 11, height: 11 }} />}
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.file}</span>
                <span style={{ color: "#a6e3a1" }}>+{g.added}</span>
                <span style={{ color: "#f38ba8" }}>−{g.removed}</span>
              </button>
              {!closed &&
                g.chapters.map((c) => {
                  const here = c.index === current;
                  const yours = c.author === "navigator";
                  const diff = here ? miniDiff(c.before, c.after, 4) : [];
                  return (
                    <button
                      key={c.index}
                      data-testid="pp-change"
                      data-index={c.index}
                      data-current={here ? "true" : "false"}
                      data-author={yours ? "navigator" : "agent"}
                      onClick={() => onChapter(c.index)}
                      style={{
                        display: "block",
                        width: "100%",
                        textAlign: "left",
                        border: "none",
                        borderLeft: here ? `3px solid ${yours ? "#94e2d5" : "#cba6f7"}` : yours ? "3px solid #94e2d555" : "3px solid transparent",
                        background: here ? "#2a2540" : "transparent",
                        color: "#cdd6f4",
                        cursor: "pointer",
                        padding: "4px 6px 4px 14px",
                        fontSize: 11,
                      }}
                    >
                      <div style={{ fontWeight: here ? 600 : 400 }}>
                        {c.index}. {c.title}
                        {yours && <span style={{ color: "#94e2d5", fontWeight: 600 }}> · You</span>}
                      </div>
                      <div style={{ color: "#7f849c", fontSize: 10 }}>
                        {formatClock(c.t)} · <span style={{ color: "#a6e3a1" }}>+{c.added}</span> <span style={{ color: "#f38ba8" }}>−{c.removed}</span>
                      </div>
                      {diff.length > 0 && (
                        <pre data-testid="pp-change-diff" style={{ margin: "4px 0 0", background: "#181825", borderRadius: 4, padding: "3px 6px", fontSize: 10, overflow: "hidden", whiteSpace: "pre", textOverflow: "ellipsis" }}>
                          {diff.map((l, i) => (
                            <div key={i} style={{ color: SIGN_COLORS[l.sign], overflow: "hidden", textOverflow: "ellipsis" }}>
                              {l.sign} {l.text}
                            </div>
                          ))}
                        </pre>
                      )}
                    </button>
                  );
                })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
