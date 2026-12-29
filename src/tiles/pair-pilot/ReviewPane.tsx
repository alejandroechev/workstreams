/**
 * A PR's review in the Pair Pilot tile (ADR 069): the bar above the ask box
 * with what waits for you now (the tour's plan, a command, a finding, the
 * background review), and the Review pane: the PR, what was shown and what
 * was skipped, the findings, and the comments you approve and post.
 */
import { useEffect, useState } from "react";
import { ArrowTopRightOnSquareIcon, CheckCircleIcon, CheckIcon, ExclamationTriangleIcon, PlayIcon, TrashIcon } from "@heroicons/react/24/outline";
import type { ReviewSnapshot } from "../../domain/pair-pilot/review/session";
import type { ReviewComment, ReviewedFinding, Severity } from "../../domain/pair-pilot/review/types";
import { placementNote } from "../../domain/pair-pilot/review/comments";

const btn: React.CSSProperties = { background: "#313244", border: "1px solid #45475a", borderRadius: 4, color: "#cdd6f4", cursor: "pointer", fontSize: 11, padding: "3px 9px", display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" };
const primary: React.CSSProperties = { ...btn, background: "#89b4fa", borderColor: "#89b4fa", color: "#11111b", fontWeight: 600 };
const icon = { width: 13, height: 13, flexShrink: 0 };
const faint = "#7f849c";
const area: React.CSSProperties = { width: "100%", boxSizing: "border-box", background: "#11111b", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: "4px 6px", fontSize: 12, fontFamily: "inherit", resize: "vertical" };
const heading: React.CSSProperties = { margin: "12px 0 4px", fontSize: 11, fontWeight: 600, color: "#a6adc8" };
const SEVERITY_COLORS: Record<Severity, string> = { critical: "#f38ba8", high: "#fab387", medium: "#f9e2af", low: "#a6adc8" };

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const place = (c: { path: string; startLine: number; endLine: number }) => `${c.path}:${c.startLine}${c.endLine === c.startLine ? "" : `–${c.endLine}`}`;
const finders = (f: ReviewedFinding) => (f.foundBy.length > 1 ? "GPT and Claude" : f.foundBy[0] === "gpt" ? "GPT" : "Claude");

export interface ReviewActions {
  onRetryLoad(): void;
  onStart(): void;
  onResize(size: "shorter" | "deeper"): void;
  onResume(): void;
  onEndTour(): void;
  onFindings(): void;
  onRunAgain(): void;
  onCommand(run: boolean): void;
  onDecide(id: string, decision: "comment" | "dismissed", text?: string): void;
  onGoTo(path: string): void;
  onEdit(id: string, text: string): void;
  onApprove(id: string, on: boolean): void;
  onRemove(id: string): void;
  onPost(): void;
  onOpenUrl(url: string): void;
  onOpenPane(): void;
}

/** The problem, who found it and the fix; the narrator's doubt, when it has one. */
function FindingText({ f }: { f: ReviewedFinding }) {
  return (
    <>
      <div style={{ display: "flex", gap: 6, alignItems: "baseline", flexWrap: "wrap" }}>
        <span style={{ color: SEVERITY_COLORS[f.severity], fontWeight: 600 }}>{f.severity[0]!.toUpperCase() + f.severity.slice(1)}</span>
        <span style={{ fontWeight: 600 }}>{f.title}</span>
        <span style={{ color: faint }}>Found by {finders(f)}</span>
        {f.verdict === "doubted" && (
          <span data-testid="pp-review-doubted" style={{ color: "#f9e2af", display: "inline-flex", gap: 3, alignItems: "center" }}>
            <ExclamationTriangleIcon style={icon} /> The narrator doubts it{f.reason ? `: ${f.reason}` : ""}
          </span>
        )}
      </div>
      <div style={{ marginTop: 3 }}>{f.problem}</div>
      {f.suggestion && <div style={{ marginTop: 3, color: "#a6adc8" }}>Fix: {f.suggestion}</div>}
    </>
  );
}

function FindingCard({ f, a }: { f: ReviewedFinding; a: ReviewActions }) {
  const [text, setText] = useState(f.draft);
  useEffect(() => setText(f.draft), [f.id, f.draft]);
  return (
    <div data-testid="pp-review-finding" data-id={f.id}>
      <FindingText f={f} />
      <textarea data-testid="pp-review-draft" aria-label="Comment" rows={3} value={text} onChange={(e) => setText(e.target.value)} style={{ ...area, marginTop: 6 }} />
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button data-testid="pp-review-comment" title="Keep it in your list. Nothing is posted yet" disabled={!text.trim()} onClick={() => a.onDecide(f.id, "comment", text)} style={primary}>Comment</button>
        <button data-testid="pp-review-dismiss" onClick={() => a.onDecide(f.id, "dismissed")} style={btn}>Dismiss</button>
        <span style={{ color: faint, alignSelf: "center" }}>or ask about it below</span>
      </div>
    </div>
  );
}

function PlanCard({ r, a }: { r: ReviewSnapshot; a: ReviewActions }) {
  const plan = r.plan!;
  const planned = plan.chapters.reduce((n, c) => n + c.key.length + c.routine.length, 0);
  const total = r.coverage?.totalChanges ?? planned;
  return (
    <div data-testid="pp-review-plan">
      <div style={{ fontWeight: 600 }}>
        {count(plan.chapters.length, "chapter")}, about {count(plan.minutes, "minute")}
        <span style={{ color: faint, fontWeight: 400 }}> · shows {planned.toLocaleString("en")} of {count(total, "change")}</span>
      </div>
      <ol style={{ margin: "4px 0", paddingLeft: 20, maxHeight: 160, overflowY: "auto" }}>
        {plan.chapters.map((c, i) => (
          <li key={i}>
            {c.title} <span style={{ color: faint }}>{[c.key.length > 0 && `${c.key.length} key`, c.routine.length > 0 && `${c.routine.length} routine`].filter(Boolean).join(", ")}</span>
          </li>
        ))}
      </ol>
      {plan.summary && <div style={{ color: "#a6adc8" }}>{plan.summary}</div>}
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button data-testid="pp-review-start" onClick={a.onStart} style={primary}><PlayIcon style={icon} /> Start</button>
        <button data-testid="pp-review-shorter" onClick={() => a.onResize("shorter")} style={btn}>Shorter</button>
        <button data-testid="pp-review-deeper" onClick={() => a.onResize("deeper")} style={btn}>Deeper</button>
      </div>
    </div>
  );
}

/** What waits for you now; nothing while the tour plays. `asking`: the agent waits for your answer. */
export function ReviewBar({ r, turnActive, asking, paneOpen, a }: { r: ReviewSnapshot; turnActive: boolean; asking: boolean; paneOpen: boolean; a: ReviewActions }) {
  const current = r.findings.find((f) => f.id === r.current);
  const row = (text: React.ReactNode, ...buttons: React.ReactNode[]) => (
    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <span>{text}</span>
      {buttons}
    </div>
  );
  let body: React.ReactNode = null;
  let state = "";
  if (r.loadError) {
    state = "load-error";
    body = row(<>The PR&apos;s changes couldn&apos;t be read: {r.loadError}</>, <button key="r" data-testid="pp-review-reload" onClick={a.onRetryLoad} style={btn}>Try again</button>);
  } else if (r.loading) {
    state = "loading";
    body = row("Getting the PR's changes…");
  } else if (r.command !== null) {
    state = "command";
    body = row(
      <>Run <code data-testid="pp-review-command" style={{ background: "#11111b", padding: "1px 5px", borderRadius: 3 }}>{r.command}</code> in the PR&apos;s worktree?</>,
      <button key="y" data-testid="pp-review-run" onClick={() => a.onCommand(true)} style={primary}>Run</button>,
      <button key="n" data-testid="pp-review-dont-run" onClick={() => a.onCommand(false)} style={btn}>Don&apos;t run</button>,
    );
  } else if (r.phase === "tour" && r.plan && !r.plan.accepted && asking) {
    state = "plan";
    body = <PlanCard r={r} a={a} />;
  } else if (current && asking) {
    state = "finding";
    body = <FindingCard f={current} a={a} />;
  } else if ((r.phase === "tour" || r.phase === "findings") && !turnActive) {
    state = "stopped";
    body = row(r.phase === "tour" ? "The tour stopped." : "The findings tour stopped.", <button key="g" data-testid="pp-review-resume" onClick={a.onResume} style={primary}>Go on</button>);
  } else if (r.phase === "toured") {
    state = `review-${r.run.status}`;
    body =
      r.run.status === "ready"
        ? row("The background review is ready.", <button key="f" data-testid="pp-review-findings" onClick={a.onFindings} style={primary}>Go through the findings</button>)
        : r.run.status === "running"
          ? row("The background review is still running. Keep asking, or leave: the Inbox tells you when it's ready.")
          : row(<>The background review failed{r.run.error ? `: ${r.run.error}` : "."}</>, <button key="a" data-testid="pp-review-again" onClick={a.onRunAgain} style={btn}>Run it again</button>);
  } else if (r.phase === "done" && !paneOpen) {
    const open = r.comments.filter((c) => c.status !== "posted").length;
    if (open > 0) {
      state = "comments";
      body = row(`${count(open, "comment")} not posted yet.`, <button key="c" data-testid="pp-review-open-comments" onClick={a.onOpenPane} style={primary}>Review and post</button>);
    }
  }
  if (!body) return null;
  return (
    <div data-testid="pp-review-bar" data-state={state} data-pp-keep-focus style={{ padding: "7px 10px", borderTop: "1px solid #313244", background: "#1e2233", color: "#cdd6f4", fontSize: 12, maxHeight: "45%", overflowY: "auto", flexShrink: 0 }}>
      {body}
    </div>
  );
}

const STATUS: Record<ReviewComment["status"], string> = { draft: "", posting: "Posting…", posted: "Posted", failed: "Not posted" };

function CommentRow({ c, a }: { c: ReviewComment; a: ReviewActions }) {
  const fixed = c.status === "posting" || c.status === "posted";
  const note = placementNote(c);
  return (
    <li data-testid="pp-review-comment-row" data-id={c.id} data-status={c.status} style={{ borderTop: "1px solid #313244", padding: "6px 0" }}>
      <div style={{ display: "flex", gap: 6, alignItems: "baseline" }}>
        <button onClick={() => a.onGoTo(c.path)} title="Open the file" style={{ background: "none", border: "none", padding: 0, color: "#89b4fa", cursor: "pointer", fontFamily: "ui-monospace, monospace", fontSize: 11, textAlign: "left", overflowWrap: "anywhere" }}>
          {place(c)}{c.side === "old" ? " (before)" : ""}
        </button>
        <span style={{ color: faint }}>{c.findingId ? "Finding" : "Your note"}</span>
        <span style={{ marginLeft: "auto", color: c.status === "posted" ? "#a6e3a1" : c.status === "failed" ? "#f38ba8" : faint, whiteSpace: "nowrap" }}>
          {c.status === "posted" && c.url ? <button onClick={() => a.onOpenUrl(c.url!)} style={{ background: "none", border: "none", padding: 0, color: "#a6e3a1", cursor: "pointer", fontSize: 11 }}>Posted</button> : STATUS[c.status]}
        </span>
      </div>
      {fixed ? (
        <div style={{ whiteSpace: "pre-wrap", margin: "4px 0", color: "#a6adc8" }}>{c.text}</div>
      ) : (
        <textarea data-testid="pp-review-comment-text" aria-label={`Comment on ${place(c)}`} rows={3} value={c.text} onChange={(e) => a.onEdit(c.id, e.target.value)} style={{ ...area, margin: "4px 0" }} />
      )}
      {note && !fixed && <div data-testid="pp-review-placement" style={{ color: faint }}>{note}</div>}
      {c.error && <div data-testid="pp-review-comment-error" style={{ color: "#f38ba8" }}>{c.error}</div>}
      {!fixed && (
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <label style={{ display: "inline-flex", gap: 4, alignItems: "center", cursor: "pointer" }}>
            <input data-testid="pp-review-approve" type="checkbox" checked={c.approved} disabled={!c.text.trim()} onChange={(e) => a.onApprove(c.id, e.target.checked)} /> Post this
          </label>
          <button data-testid="pp-review-remove" aria-label="Remove" title="Remove" onClick={() => a.onRemove(c.id)} style={{ ...btn, marginLeft: "auto", padding: "2px 5px" }}><TrashIcon style={icon} /></button>
        </div>
      )}
    </li>
  );
}

export function ReviewPane({ r, a }: { r: ReviewSnapshot; a: ReviewActions }) {
  const cov = r.coverage;
  const approved = r.comments.filter((c) => c.approved && c.status !== "posted" && c.status !== "posting").length;
  const over = r.phase !== "new" && r.phase !== "tour";
  const skipped = cov?.skipped ?? [];
  return (
    <div data-testid="pp-review-pane" data-phase={r.phase} data-pp-keep-focus style={{ padding: 8, overflowY: "auto", fontSize: 11, color: "#cdd6f4", minHeight: 0, flex: 1 }}>
      <div style={{ fontSize: 12, fontWeight: 600 }}>{r.target.title}</div>
      <div style={{ color: faint, margin: "2px 0 6px" }}>PR {r.target.prId} by {r.target.author}</div>
      <button data-testid="pp-review-open-pr" onClick={() => a.onOpenUrl(r.target.url)} style={btn}><ArrowTopRightOnSquareIcon style={icon} /> Open the PR</button>
      {cov && (
        <>
          <h3 style={heading}>Shown</h3>
          <div data-testid="pp-review-coverage">{cov.shownLines.toLocaleString("en")} of {count(cov.totalLines, "changed line")}</div>
          {r.plan?.accepted && (
            <ul style={{ listStyle: "none", margin: "4px 0", padding: 0 }}>
              {r.plan.chapters.map((c, i) => {
                const left = new Set(skipped.flatMap((s) => s.ids));
                const seen = [...c.key, ...c.routine].every((id) => !left.has(id));
                return (
                  <li key={i} style={{ display: "flex", gap: 4, color: seen ? "#a6adc8" : "#cdd6f4" }}>
                    {seen ? <CheckIcon aria-label="Shown" style={{ ...icon, color: "#a6e3a1" }} /> : <span style={{ width: 13, flexShrink: 0 }} />} {c.title}
                  </li>
                );
              })}
            </ul>
          )}
          {r.phase === "tour" && r.plan?.accepted && <button data-testid="pp-review-end-tour" onClick={a.onEndTour} style={{ ...btn, marginTop: 4 }}>End the tour</button>}
          {over && skipped.length > 0 && (
            <>
              <h3 style={heading}>Skipped</h3>
              <ul data-testid="pp-review-skipped" style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: 180, overflowY: "auto" }}>
                {skipped.map((s) => (
                  <li key={s.path} style={{ display: "flex", gap: 6 }}>
                    <button onClick={() => a.onGoTo(s.path)} style={{ background: "none", border: "none", padding: 0, color: "#a6adc8", cursor: "pointer", fontFamily: "ui-monospace, monospace", fontSize: 11, textAlign: "left", overflowWrap: "anywhere" }}>{s.path}</button>
                    <span style={{ color: faint, marginLeft: "auto", whiteSpace: "nowrap" }}>{count(s.lines, "line")}{s.generated ? ", generated" : ""}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {r.findings.length > 0 && (
        <>
          <h3 style={heading}>Findings</h3>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {r.findings.map((f) => (
              <li key={f.id} data-testid="pp-review-finding-row" data-id={f.id} data-decision={f.decision ?? ""} style={{ borderTop: "1px solid #313244", padding: "6px 0" }}>
                <FindingText f={f} />
                <div style={{ display: "flex", gap: 6, marginTop: 4, alignItems: "center", color: faint }}>
                  {f.decision === "comment" ? <><CheckCircleIcon style={icon} /> In your comments</> : f.decision === "dismissed" ? <>Dismissed <button onClick={() => a.onDecide(f.id, "comment")} style={btn}>Comment after all</button></> : "Not gone through yet"}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <h3 style={heading}>Comments</h3>
      {r.comments.length === 0 ? (
        <div style={{ color: faint }}>None yet. Select lines in the code, write in the box and press Save note.</div>
      ) : (
        <>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>{r.comments.map((c) => <CommentRow key={c.id} c={c} a={a} />)}</ul>
          <button data-testid="pp-review-post" disabled={!over || approved === 0 || r.posting} onClick={a.onPost} style={{ ...primary, marginTop: 6, opacity: !over || approved === 0 || r.posting ? 0.5 : 1 }}>
            {r.posting ? "Posting…" : approved === 0 ? "Post" : `Post ${count(approved, "comment")}`}
          </button>
          <div style={{ color: faint, marginTop: 4 }}>{over ? "Posts the ones you ticked, as written, in your name." : "You can post after the tour."}</div>
        </>
      )}
    </div>
  );
}
