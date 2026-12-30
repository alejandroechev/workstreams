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

/** What a finished workstream leaves on its topic (ADR 063): its agent's brief, whole or not at all. */
export function FinishDialog({ workstreamName, topicName, proposal, note, isWorktree, onSave, onCancel }: Props) {
  const [outcome, setOutcome] = useState(proposal.outcome ?? "");
  const [brief, setBrief] = useState(proposal.brief ?? "");
  const links = proposal.links ?? [];
  const [deleteWorktree, setDeleteWorktree] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const something = !!outcome.trim() || !!brief.trim() || links.length > 0;

  const save = async (remember: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await onSave(remember ? { outcome: outcome.trim(), brief: brief.trim(), links } : { outcome: "", brief: "", links: [] }, isWorktree && deleteWorktree);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Finish “${workstreamName}”`} testId="finish-dialog" onCancel={busy ? () => {} : onCancel}>
      {note && <div data-testid="finish-note" style={{ marginTop: 10, fontSize: 12, color: colors.yellow }}>{note}</div>}
      <label style={labelStyle} htmlFor="finish-outcome">What it achieved</label>
      <input id="finish-outcome" data-testid="finish-outcome" value={outcome} onChange={(e) => setOutcome(e.target.value)} style={fieldStyle} />
      <label style={labelStyle} htmlFor="finish-brief">Brief for later agents in &ldquo;{topicName}&rdquo;</label>
      <textarea id="finish-brief" data-testid="finish-brief" rows={9} value={brief} onChange={(e) => setBrief(e.target.value)} style={{ ...fieldStyle, resize: "vertical", lineHeight: 1.45 }} />
      {links.length > 0 && (
        <div data-testid="finish-links" style={{ marginTop: 8, fontSize: 11, color: colors.dim }}>
          {links.map((link) => <div key={link.url} style={{ overflowWrap: "anywhere" }}>{link.title || link.url} <span style={{ color: colors.faint }}>{link.url}</span></div>)}
        </div>
      )}
      {isWorktree && (
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 12, fontSize: 12, color: colors.dim }}>
          <input type="checkbox" data-testid="finish-delete-worktree" checked={deleteWorktree} onChange={(e) => setDeleteWorktree(e.target.checked)} />
          Also delete the worktree directory on disk
        </label>
      )}
      {error && <div role="alert" data-testid="finish-error" style={{ marginTop: 10, fontSize: 12, color: colors.red }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 18, flexWrap: "wrap" }}>
        <Button data-testid="finish-cancel" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button data-testid="finish-forget" onClick={() => void save(false)} disabled={busy}>Archive without remembering</Button>
        <Button data-testid="finish-save" primary onClick={() => void save(true)} disabled={busy || !something}>Remember and archive</Button>
      </div>
    </Dialog>
  );
}
