import { useState } from "react";
import type { LogEntry, Topic } from "../domain/topics";
import { headline } from "../domain/topics";
import { Button, colors, fieldStyle } from "./ui";

interface Props {
  topic: Topic;
  log: LogEntry[];
  /** Whether it was saved. */
  onAdd: (text: string, replaces: number | null) => Promise<boolean>;
  onErase: (number: number) => void;
  onAuto: (on: boolean) => void;
  onOpenLink: (url: string) => void;
}

const rowStyle = { display: "flex", alignItems: "flex-start", gap: 10, padding: "7px 0", borderBottom: `1px solid ${colors.line}`, fontSize: 12 } as const;
const plain = { background: "none", border: "none", font: "inherit", padding: 0, cursor: "pointer", textAlign: "left" } as const;

function day(createdAt: string): string {
  const seconds = Number(createdAt);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
}

/**
 * What a topic remembers (ADR 063): one brief per finished workstream, and
 * notes. A line each until opened, in a box that scrolls.
 */
export function TopicMemory({ topic, log, onAdd, onErase, onAuto, onOpenLink }: Props) {
  const [text, setText] = useState("");
  const [replaces, setReplaces] = useState("");
  const [erasing, setErasing] = useState<number | null>(null);
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const toggle = (n: number) => setOpen((was) => { const next = new Set(was); if (!next.delete(n)) next.add(n); return next; });
  return (
    <div style={{ background: colors.mantle, border: `1px solid ${colors.line}`, borderRadius: 6, padding: "4px 12px" }} data-testid="topic-log">
      <label style={{ display: "flex", gap: 8, alignItems: "center", padding: "7px 0", fontSize: 12, color: colors.dim, borderBottom: `1px solid ${colors.line}` }}>
        <input type="checkbox" data-testid="topic-auto-remember" checked={!!topic.auto_remember} onChange={(e) => onAuto(e.target.checked)} />
        Finish without asking me: keep the agent&rsquo;s brief and archive
      </label>
      <div data-testid="topic-log-list" style={{ maxHeight: 320, overflowY: "auto" }}>
        {log.length === 0 && <div style={{ ...rowStyle, border: "none", color: colors.faint }}>Nothing yet. A finished workstream leaves its brief here.</div>}
        {log.slice().reverse().map((entry) => {
          const old = entry.erased || entry.replaced_by !== null;
          const whole = entry.text ?? "";
          const short = headline(whole);
          const more = short !== whole.trim();
          return (
            <div key={entry.number} data-testid={`log-entry-${entry.number}`} data-current={!old} style={{ ...rowStyle, opacity: old ? 0.5 : 1 }}>
              <span style={{ color: colors.faint, width: 28, flexShrink: 0 }}>#{entry.number}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontStyle: entry.erased ? "italic" : undefined }}>
                  {entry.erased ? "Erased" : open.has(entry.number) ? <WithLinks text={whole} onOpen={onOpenLink} /> : short}
                </div>
                <div style={{ fontSize: 10, color: colors.faint, marginTop: 2 }}>
                  {[entry.author_name ?? "You", day(entry.created_at), entry.replaces !== null && `replaces #${entry.replaces}`, entry.replaced_by !== null && `replaced by #${entry.replaced_by}`].filter(Boolean).join(" · ")}
                  {more && !entry.erased && <> · <button type="button" data-testid={`log-open-${entry.number}`} aria-expanded={open.has(entry.number)} onClick={() => toggle(entry.number)} style={{ ...plain, color: colors.blue }}>{open.has(entry.number) ? "Show less" : "Show all"}</button></>}
                </div>
              </div>
              {!entry.erased && (erasing === entry.number ? (
                <span style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 11, color: colors.dim }}>
                  Erase for good?
                  <Button small danger data-testid={`log-erase-confirm-${entry.number}`} onClick={() => { setErasing(null); onErase(entry.number); }}>Erase</Button>
                  <Button small onClick={() => setErasing(null)}>Keep</Button>
                </span>
              ) : (
                <Button small data-testid={`log-erase-${entry.number}`} style={{ color: colors.faint, borderColor: "transparent" }} onClick={() => setErasing(entry.number)}>Erase…</Button>
              ))}
            </div>
          );
        })}
      </div>
      <form
        style={{ display: "flex", gap: 6, padding: "8px 0", alignItems: "flex-start" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          void onAdd(text, replaces ? Number(replaces) : null).then((ok) => { if (ok) { setText(""); setReplaces(""); } });
        }}
      >
        <textarea data-testid="log-text" aria-label="New note" rows={1} value={text} placeholder="Add a note. It can't be edited later." onChange={(e) => setText(e.target.value)} style={{ ...fieldStyle, resize: "vertical" }} />
        <select data-testid="log-replaces" aria-label="Replaces" value={replaces} onChange={(e) => setReplaces(e.target.value)} style={{ ...fieldStyle, width: 130 }}>
          <option value="">Replaces nothing</option>
          {log.filter((e) => !e.erased && e.replaced_by === null).reverse().map((e) => <option key={e.number} value={e.number}>Replaces #{e.number}</option>)}
        </select>
        <Button type="submit" data-testid="log-add" disabled={!text.trim()}>Add</Button>
      </form>
    </div>
  );
}

/** Its text with web addresses that open. */
function WithLinks({ text, onOpen }: { text: string; onOpen: (url: string) => void }) {
  return <>{text.split(/(https?:\/\/[^\s)<>"]+)/).map((part, i) => (i % 2 === 1 ? <button key={i} type="button" onClick={() => onOpen(part)} style={{ ...plain, color: colors.blue, overflowWrap: "anywhere" }}>{part}</button> : part))}</>;
}
