import { useState } from "react";
import { ArrowPathIcon, ExclamationTriangleIcon, XMarkIcon } from "@heroicons/react/20/solid";
import { askLabel, type AgentAsk } from "../domain/start-workstream";
import { compareNames, type Tag, type Topic } from "../domain/topics";
import { Button, colors, Dialog, errorText, fieldStyle, labelStyle } from "./ui";

/** Type what you want and press Enter: a topic with one workstream, already working on it (ADR 063). */
export function OneBox({ onStart }: { onStart: (goal: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onStart(text.trim());
      setText("");
    } catch (e) {
      // What you typed stays, so you can try again.
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ padding: "2px 8px 6px" }}>
      <textarea
        data-testid="one-box" aria-label="Start something" placeholder="Start something, press Enter" rows={text.length > 32 || text.includes("\n") ? 3 : 1} value={text} readOnly={busy}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void start();
        }}
        style={{ ...fieldStyle, fontSize: 12, resize: "none", opacity: busy ? 0.6 : 1 }}
      />
      {error && <div role="alert" data-testid="one-box-error" style={{ fontSize: 10, color: colors.red, marginTop: 2 }}>{error}</div>}
    </div>
  );
}

interface AsksProps {
  asks: AgentAsk[];
  nameOf: (workstreamId: string) => string;
  onStartWithoutBrief: (ask: AgentAsk) => void;
  onStartWithBrief: (ask: AgentAsk) => void;
  onReviewFinish: (ask: AgentAsk) => void;
  onDismiss: (ask: AgentAsk) => void;
}

/** What is under way with an agent: a brief being written, a copy, or a Finish. */
export function AsksList({ asks, nameOf, onStartWithoutBrief, onStartWithBrief, onReviewFinish, onDismiss }: AsksProps) {
  return (
    <>
      {asks.map((ask) => {
        const failed = ask.status === "failed";
        const Icon = failed ? ExclamationTriangleIcon : ArrowPathIcon;
        const working = ask.status === "working" || ask.status === "opening";
        return (
          <div key={ask.id} data-testid={`ask-${ask.id}`} data-kind={ask.kind} data-status={ask.status} style={{ margin: "0 8px 6px", padding: "6px 8px", border: `1px solid ${failed ? colors.red : colors.edge}`, borderRadius: 4, fontSize: 11, color: colors.dim }}>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <Icon style={{ width: 12, height: 12, flexShrink: 0, color: failed ? colors.red : colors.blue }} />
              <span style={{ flex: 1, minWidth: 0, color: colors.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {ask.kind === "finish" ? nameOf(ask.workstreamId) : ask.data.name ?? ask.data.options?.goal}
              </span>
              {!working && (
                <button type="button" aria-label="Cancel" title={failed ? "Dismiss" : "Cancel"} data-testid={`ask-dismiss-${ask.id}`} onClick={() => onDismiss(ask)} style={{ background: "none", border: "none", color: colors.faint, cursor: "pointer", padding: 0, display: "flex" }}>
                  <XMarkIcon style={{ width: 12, height: 12 }} />
                </button>
              )}
            </div>
            <div data-testid={`ask-label-${ask.id}`} style={{ marginTop: 2, color: failed ? colors.red : colors.faint, overflowWrap: "anywhere" }}>
              {askLabel(ask)}{!failed && ask.kind === "brief" && `, from ${nameOf(ask.workstreamId)}`}
            </div>
            {ask.kind === "brief" && !working && <Button small style={{ marginTop: 4 }} data-testid={`ask-start-${ask.id}`} onClick={() => onStartWithoutBrief(ask)}>Start without a brief</Button>}
            {ask.kind === "fork" && failed && <Button small style={{ marginTop: 4 }} data-testid={`ask-brief-${ask.id}`} onClick={() => onStartWithBrief(ask)}>Start with a brief</Button>}
            {ask.kind === "finish" && ask.status === "ready" && <Button small primary style={{ marginTop: 4 }} data-testid={`ask-review-${ask.id}`} onClick={() => onReviewFinish(ask)}>Choose what to keep</Button>}
          </div>
        );
      })}
    </>
  );
}

/** Moves a workstream to another topic, or to a new one. */
export function MoveDialog({ workstreamName, topicId, topics, onMove, onCancel }: { workstreamName: string; topicId: string; topics: Topic[]; onMove: (to: { topicId: string } | { newTopic: string }) => Promise<void>; onCancel: () => void }) {
  const NEW = "__new__";
  const others = topics.filter((t) => t.id !== topicId && t.status === "active").sort((a, b) => compareNames(a.name, b.name));
  const [target, setTarget] = useState(others[0]?.id ?? NEW);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title={`Move “${workstreamName}” to a topic`} testId="move-dialog" onCancel={onCancel}>
      <form onSubmit={(e) => { e.preventDefault(); onMove(target === NEW ? { newTopic: name.trim() } : { topicId: target }).catch((x: unknown) => setError(errorText(x))); }}>
        <label style={labelStyle} htmlFor="move-topic">Topic</label>
        <select id="move-topic" data-testid="move-topic" value={target} onChange={(e) => setTarget(e.target.value)} style={fieldStyle}>
          {others.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          <option value={NEW}>New topic…</option>
        </select>
        {target === NEW && <input data-testid="move-new-topic" aria-label="New topic's name" autoFocus placeholder="Topic name" value={name} onChange={(e) => setName(e.target.value)} style={{ ...fieldStyle, marginTop: 6 }} />}
        {error && <div role="alert" style={{ marginTop: 8, fontSize: 12, color: colors.red }}>{error}</div>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 18 }}>
          <Button onClick={onCancel}>Cancel</Button>
          <Button type="submit" primary data-testid="move-submit" disabled={target === NEW && !name.trim()}>Move</Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Renames and deletes tags. Deleting one only takes it off its topics. */
export function TagsDialog({ tags, onRename, onDelete, onCreate, onClose }: { tags: Tag[]; onRename: (id: string, name: string) => Promise<void>; onDelete: (id: string) => Promise<void>; onCreate: (name: string) => Promise<void>; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const attempt = (work: Promise<void>) => work.then(() => setError(null)).catch((e: unknown) => setError(errorText(e)));
  return (
    <Dialog title="Tags" testId="tags-dialog" onCancel={onClose}>
      <div style={{ marginTop: 10 }}>
        {tags.slice().sort((a, b) => compareNames(a.name, b.name)).map((tag) => (
          <div key={`${tag.id}:${tag.name}`} style={{ display: "flex", gap: 6, marginBottom: 6 }}>
            <input aria-label={`Name of tag ${tag.name}`} data-testid={`tag-name-${tag.id}`} defaultValue={tag.name} style={fieldStyle}
              onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
              onBlur={(e) => { const next = e.target.value.trim(); if (next && next !== tag.name) void attempt(onRename(tag.id, next)); }} />
            <Button danger small data-testid={`tag-delete-${tag.id}`} onClick={() => void attempt(onDelete(tag.id))}>Delete</Button>
          </div>
        ))}
        <form style={{ display: "flex", gap: 6 }} onSubmit={(e) => { e.preventDefault(); if (name.trim()) void attempt(onCreate(name.trim()).then(() => setName(""))); }}>
          <input aria-label="New tag's name" data-testid="tag-new" placeholder="New tag" value={name} onChange={(e) => setName(e.target.value)} style={fieldStyle} />
          <Button type="submit" small disabled={!name.trim()}>Add</Button>
        </form>
      </div>
      {error && <div role="alert" style={{ marginTop: 8, fontSize: 12, color: colors.red }}>{error}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}><Button onClick={onClose}>Done</Button></div>
    </Dialog>
  );
}
