import { useState } from "react";
import type { FinishProposal } from "../domain/start-workstream";
import { Button, colors, Dialog, errorText, fieldStyle, labelStyle } from "./ui";

interface Props {
  workstreamName: string;
  topicName: string;
  proposal: FinishProposal;
  /** Why its agent proposed nothing, when it didn't. */
  note?: string;
  isWorktree: boolean;
  /** Saves what was kept, then archives. */
  onSave: (kept: FinishProposal, deleteWorktree: boolean) => Promise<void>;
  onCancel: () => void;
}

/** What a finished workstream leaves on its topic: its agent proposed it, you choose (ADR 063). */
export function FinishDialog({ workstreamName, topicName, proposal, note, isWorktree, onSave, onCancel }: Props) {
  const [outcome, setOutcome] = useState(proposal.outcome);
  const [entries, setEntries] = useState(() => proposal.entries.map((e) => ({ ...e, keep: true })));
  const [links, setLinks] = useState(() => proposal.links.map((l) => ({ ...l, keep: true })));
  const [deleteWorktree, setDeleteWorktree] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave({
        outcome: outcome.trim(),
        entries: entries.filter((e) => e.keep && e.text.trim()).map(({ keep: _keep, ...entry }) => ({ ...entry, text: entry.text.trim() })),
        links: links.filter((l) => l.keep).map(({ keep: _keep, ...link }) => link),
      }, isWorktree && deleteWorktree);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  const row = { display: "flex", gap: 8, alignItems: "flex-start", padding: "4px 0", fontSize: 12 } as const;

  return (
    <Dialog title={`Finish “${workstreamName}”`} testId="finish-dialog" onCancel={busy ? () => {} : onCancel}>
      {note && <div data-testid="finish-note" style={{ marginTop: 10, fontSize: 12, color: colors.yellow }}>{note}</div>}
      <label style={labelStyle} htmlFor="finish-outcome">What it achieved (goes in the log too)</label>
      <input id="finish-outcome" data-testid="finish-outcome" value={outcome} onChange={(e) => setOutcome(e.target.value)} style={fieldStyle} />
      <div style={labelStyle}>Add to the log of &ldquo;{topicName}&rdquo;. Entries can&rsquo;t be edited later.</div>
      {entries.length === 0 && <div style={{ fontSize: 12, color: colors.faint }}>Nothing proposed.</div>}
      {entries.map((entry, i) => (
        <div key={i} style={row}>
          <input type="checkbox" data-testid={`finish-entry-${i}`} aria-label={`Keep entry ${i + 1}`} checked={entry.keep} onChange={(e) => setEntries((all) => all.map((x, n) => (n === i ? { ...x, keep: e.target.checked } : x)))} />
          <div style={{ flex: 1 }}>
            <textarea aria-label={`Entry ${i + 1}`} rows={2} value={entry.text} disabled={!entry.keep} onChange={(e) => setEntries((all) => all.map((x, n) => (n === i ? { ...x, text: e.target.value } : x)))} style={{ ...fieldStyle, resize: "vertical", opacity: entry.keep ? 1 : 0.5 }} />
            {entry.replaces != null && <div style={{ fontSize: 10, color: colors.faint }}>Replaces #{entry.replaces}</div>}
          </div>
        </div>
      ))}
      {links.length > 0 && <div style={labelStyle}>Links</div>}
      {links.map((link, i) => (
        <label key={link.url} style={row}>
          <input type="checkbox" data-testid={`finish-link-${i}`} checked={link.keep} onChange={(e) => setLinks((all) => all.map((x, n) => (n === i ? { ...x, keep: e.target.checked } : x)))} />
          <span>{link.title || link.url} <span style={{ color: colors.faint, wordBreak: "break-all" }}>{link.url}</span></span>
        </label>
      ))}
      {isWorktree && (
        <label style={{ ...row, marginTop: 12, color: colors.dim }}>
          <input type="checkbox" data-testid="finish-delete-worktree" checked={deleteWorktree} onChange={(e) => setDeleteWorktree(e.target.checked)} />
          Also delete the worktree directory on disk
        </label>
      )}
      {error && <div role="alert" data-testid="finish-error" style={{ marginTop: 10, fontSize: 12, color: colors.red }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 18 }}>
        <Button data-testid="finish-cancel" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button data-testid="finish-save" primary onClick={() => void save()} disabled={busy}>Save and archive</Button>
      </div>
    </Dialog>
  );
}
