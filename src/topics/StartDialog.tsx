import { useEffect, useMemo, useState } from "react";
import { mainInput, type TemplateEntry } from "../domain/pipelines";
import { defaultSetup, setupProblem, withMainInput, type PipelineSetup } from "../domain/pipeline-setup";
import { MODE_LABELS } from "../domain/session-switch";
import type { WorkstreamMode } from "../domain/types";
import { PipelineSetupForm } from "../tiles/pipeline/PipelineSetupForm";
import { MODE_ICONS, MODE_ORDER } from "../workstream/mode-icons";
import { compareNames, type Topic } from "../domain/topics";
import { selectableRepositories } from "../domain/repository-visibility";
import type { ExistingWorktree, Place, StartMode, StartOptions, StartPreview } from "../domain/start-workstream";
import type { Project } from "../domain/types";
import { DEFAULT_REVIEWERS, isPrLink, notImported } from "../domain/pair-pilot/review/start";
import type { WatchedPrOption } from "../domain/pair-pilot/review/types";
import { Button, colors, Dialog, errorText, fieldStyle, labelStyle } from "./ui";

interface Props {
  /** The workstream it starts from; without one it is a new workstream in `topicId` ("" for one of its own). */
  parent?: { workstreamId: string; tileId: string; name: string };
  topicId: string;
  topics: Topic[];
  projects: Project[];
  preview: (options: StartOptions) => Promise<StartPreview>;
  /** Resolves once it is under way. */
  onStart: (options: StartOptions) => Promise<void>;
  /** The pipeline templates, read when Pipeline is chosen (ADR 064). */
  templates?: () => Promise<TemplateEntry[]>;
  /** A repository's existing worktrees, read when "An existing worktree" is chosen. */
  worktrees?: (projectId: string) => Promise<ExistingWorktree[]>;
  /** Opens on the review of this PR (the Inbox's Review button, ADR 069). */
  reviewUrl?: string;
  /** Open PRs to pick for a review, read when Review is chosen. */
  watchedPrs?: () => Promise<WatchedPrOption[]>;
  /** Opens the repositories, to import the one a PR needs. */
  onImportRepo?: () => void;
  onCancel: () => void;
}

const NEW = "__new__";
const PLACE_LABELS: Record<Place, string> = { worktree: "A new worktree", existing: "An existing worktree", repo: "The repository itself", folder: "Its own folder" };

/** How a worktree is named in the picker: its branch, and the folder it is in. */
function worktreeLabel(w: ExistingWorktree): string {
  const folder = w.path.split(/[\\/]/).filter(Boolean).pop() ?? w.path;
  return w.branch ? `${w.branch} · ${folder}` : `${folder} (detached)`;
}

const MODE_HELP: Record<WorkstreamMode, string> = {
  conversation: "Chat with the agent in the Copilot CLI",
  pairing: "Build together in Pair Pilot, or review a PR",
  pipeline: "Run a template's steps in the background",
};

/** A review's fields: the PR's link or one you watch, and the background review. */
function ReviewFields({ url, onUrl, background, onBackground, watched }: { url: string; onUrl(v: string): void; background: boolean; onBackground(on: boolean): void; watched?: () => Promise<WatchedPrOption[]> }) {
  const [prs, setPrs] = useState<WatchedPrOption[]>([]);
  useEffect(() => {
    let live = true;
    watched?.().then((list) => live && setPrs(list)).catch(() => {});
    return () => { live = false; };
  }, [watched]);
  return (
    <>
      <label style={labelStyle} htmlFor="start-pr-url">Pull request</label>
      <input id="start-pr-url" data-testid="start-pr-url" autoFocus value={url} placeholder="Paste its link (Azure DevOps or GitHub)" onChange={(e) => onUrl(e.target.value)} style={fieldStyle} />
      {url.trim() !== "" && !isPrLink(url) && <div data-testid="start-pr-problem" style={{ marginTop: 6, fontSize: 11, color: colors.yellow }}>This isn&apos;t the link of a pull request.</div>}
      {prs.length > 0 && (
        <select data-testid="start-pr-watched" aria-label="PRs you watch" value={prs.some((p) => p.url === url) ? url : ""} onChange={(e) => onUrl(e.target.value)} style={{ ...fieldStyle, marginTop: 6 }}>
          <option value="">Or pick one you watch</option>
          {prs.map((p) => <option key={p.url} value={p.url}>{p.repoName} {p.prId}: {p.title} ({p.author})</option>)}
        </select>
      )}
      <label style={{ display: "flex", gap: 8, alignItems: "baseline", marginTop: 12, fontSize: 12, cursor: "pointer" }}>
        <input type="checkbox" data-testid="start-pr-background" checked={background} onChange={(e) => onBackground(e.target.checked)} />
        <span>
          Review the code in the background
          <span style={{ display: "block", color: colors.faint, fontSize: 11 }}>By {DEFAULT_REVIEWERS.gpt} and {DEFAULT_REVIEWERS.claude}. You see what they found after the tour.</span>
        </span>
      </label>
    </>
  );
}

/**
 * Starting a workstream (ADR 063, ADR 064): the mode it starts in (always
 * Conversation first), a goal, a brief or the whole conversation, and where it
 * goes. A pipeline also asks for its template, inputs and when it runs.
 */
export function StartDialog({ parent, topicId, topics, projects, preview, onStart, onCancel, templates, worktrees, reviewUrl, watchedPrs, onImportRepo }: Props) {
  const [workMode, setWorkMode] = useState<WorkstreamMode>(reviewUrl ? "pairing" : "conversation");
  const [pairKind, setPairKind] = useState<"build" | "review">(reviewUrl ? "review" : "build");
  const [prUrl, setPrUrl] = useState(reviewUrl ?? "");
  const [background, setBackground] = useState(true);
  const reviewing = workMode === "pairing" && pairKind === "review";
  const [entries, setEntries] = useState<TemplateEntry[]>([]);
  const [setup, setSetup] = useState<PipelineSetup>(defaultSetup());
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<StartMode>("brief");
  const [topic, setTopic] = useState(topicId);
  const [newTopic, setNewTopic] = useState("");
  const [place, setPlace] = useState<Place | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [worktreePath, setWorktreePath] = useState<string | null>(null);
  /** The chosen repository's existing worktrees; null while they load. */
  const [repoWorktrees, setRepoWorktrees] = useState<{ projectId: string; list: ExistingWorktree[] | null } | null>(null);
  const [previewed, setPreviewed] = useState<{ key: string; preview: StartPreview | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; fork: boolean } | null>(null);

  useEffect(() => {
    if (workMode !== "pipeline" || !templates) return;
    let live = true;
    templates().then((list) => live && setEntries(list)).catch(() => live && setEntries([]));
    return () => { live = false; };
  }, [workMode, templates]);
  // The goal is the pipeline's main input (B2), named as the template names it; a brief joins it when it arrives.
  const chosenTemplate = entries.find((e) => e.id === setup.templateId)?.template;
  const goalLabel = workMode === "pipeline" && chosenTemplate ? (mainInput(chosenTemplate)?.label ?? "Goal") : "Goal";
  const templateTopic = workMode === "pipeline" ? chosenTemplate?.topic : undefined;
  const pipelineProblem = workMode === "pipeline" ? setupProblem(withMainInput(setup, entries, goal.trim() || "goal"), entries) : null;

  const pickedEvent = setup.when === "event" && chosenTemplate && !chosenTemplate.trigger ? setup.trigger : null;

  const options = useMemo<StartOptions>(() => ({
    goal: goal.trim(),
    ...(workMode !== "conversation" ? { workMode } : {}),
    ...(workMode === "pipeline" ? { pipeline: { templateId: setup.templateId, inputs: setup.inputs, startAt: setup.startAt, when: setup.when, frequency: setup.when === "schedule" ? setup.frequency : null, ...(pickedEvent ? { trigger: pickedEvent } : {}) } } : {}),
    ...(parent ? { mode, parentWorkstreamId: parent.workstreamId, parentTileId: parent.tileId } : {}),
    // No topic chosen (a start from the sidebar): it gets one of its own, as from the one box.
    ...(topic === NEW ? { newTopic: newTopic.trim() } : topic ? { topicId: topic } : {}),
    ...(projectId && place !== "folder" ? { projectId } : {}),
    ...(place ? { place } : {}),
    ...(place === "existing" && worktreePath ? { worktreePath } : {}),
  }), [goal, mode, parent, topic, newTopic, projectId, place, workMode, setup, pickedEvent, worktreePath]);

  // The goal doesn't change where it works, so typing it asks nothing.
  const { goal: _goal, mode: _mode, workMode: _workMode, pipeline: _pipeline, ...where } = options;
  const whereKey = JSON.stringify(where);
  // An existing worktree is asked about once one is chosen.
  const choosingWorktree = place === "existing" && !worktreePath;
  useEffect(() => {
    if (choosingWorktree) return;
    let current = true;
    const timer = setTimeout(() => {
      preview({ goal: "", ...(JSON.parse(whereKey) as Omit<StartOptions, "goal">) })
        .then((next) => { if (current) { setPreviewed({ key: whereKey, preview: next }); setError((e) => (e?.fork ? e : null)); } })
        .catch((e: unknown) => { if (current) { setPreviewed({ key: whereKey, preview: null }); setError({ text: errorText(e), fork: false }); } });
    }, 120);
    return () => { current = false; clearTimeout(timer); };
  }, [preview, whereKey, choosingWorktree]);

  const shown = previewed?.preview;
  const repoId = projectId ?? shown?.projectId ?? null;
  useEffect(() => {
    if (place !== "existing" || !repoId || !worktrees) return;
    let live = true;
    setRepoWorktrees({ projectId: repoId, list: null });
    worktrees(repoId)
      .then((list) => {
        if (!live) return;
        setRepoWorktrees({ projectId: repoId, list });
        // The first one is chosen, as a repository's only worktree usually is the one meant.
        setWorktreePath((chosen) => (chosen && list.some((w) => w.path === chosen) ? chosen : list[0]?.path ?? null));
      })
      .catch(() => live && setRepoWorktrees({ projectId: repoId, list: [] }));
    return () => { live = false; };
  }, [place, repoId, worktrees]);
  const listed = repoWorktrees?.projectId === repoId ? repoWorktrees.list : null;
  // What stays behind must be on screen before you can start.
  const settled = !!shown && previewed?.key === whereKey;
  const ready = settled && !!goal.trim() && (!!templateTopic || topic !== NEW || !!newTopic.trim()) && !busy && !pipelineProblem;
  const reviewReady = isPrLink(prUrl) && (topic !== NEW || !!newTopic.trim()) && !busy;
  const startReview = () => start({
    goal: `Review ${prUrl.trim()}`,
    workMode: "pairing",
    review: { url: prUrl.trim(), background, models: DEFAULT_REVIEWERS },
    ...(topic === NEW ? { newTopic: newTopic.trim() } : topic ? { topicId: topic } : {}),
  });
  const start = async (chosen: StartOptions) => {
    setBusy(true);
    setError(null);
    try {
      await onStart(chosen);
    } catch (e) {
      setError({ text: errorText(e), fork: chosen.mode === "fork" });
      setBusy(false);
    }
  };
  const missingRepo = reviewing && error ? notImported(error.text) : null;
  const currentPlace = place ?? shown?.place ?? "folder";

  return (
    <Dialog title={parent ? "New workstream from here" : "New workstream"} testId="start-dialog" onCancel={busy ? () => {} : onCancel}>
      <form onSubmit={(e) => { e.preventDefault(); if (reviewing) { if (reviewReady) void startReview(); } else if (ready) void start(options); }}>
        <div role="radiogroup" aria-label="Mode" data-testid="start-work-mode" style={{ display: "flex", gap: 4, marginBottom: 4 }}>
          {MODE_ORDER.map((m) => {
            const Icon = MODE_ICONS[m];
            const on = workMode === m;
            return (
              <button key={m} type="button" role="radio" aria-checked={on} aria-pressed={on} data-testid={`start-work-mode-${m}`} title={MODE_HELP[m]}
                onClick={() => setWorkMode(m)}
                style={{ flex: 1, display: "inline-flex", gap: 6, alignItems: "center", justifyContent: "center", padding: "6px 8px", borderRadius: 6, cursor: "pointer", fontSize: 12, fontFamily: "inherit",
                  border: `1px solid ${on ? colors.blue : colors.edge}`, background: on ? `${colors.blue}22` : "transparent", color: on ? colors.text : colors.faint }}>
                <Icon style={{ width: 14, height: 14 }} />
                {MODE_LABELS[m]}
              </button>
            );
          })}
        </div>
        {workMode === "pairing" && (
          <div role="radiogroup" aria-label="Pairing" data-testid="start-pair-kind" style={{ display: "flex", gap: 4, margin: "8px 0 4px" }}>
            {([["build", "Build", "The agent writes code with you"], ["review", "Review", "The agent walks you through a pull request"]] as const).map(([kind, label, help]) => (
              <button key={kind} type="button" role="radio" aria-checked={pairKind === kind} data-testid={`start-pair-${kind}`} title={help} onClick={() => { setPairKind(kind); setError(null); }}
                style={{ padding: "3px 12px", borderRadius: 6, cursor: "pointer", fontSize: 12, fontFamily: "inherit", border: `1px solid ${pairKind === kind ? colors.blue : colors.edge}`, background: pairKind === kind ? `${colors.blue}22` : "transparent", color: pairKind === kind ? colors.text : colors.faint }}>
                {label}
              </button>
            ))}
          </div>
        )}
        {reviewing ? (
          <ReviewFields url={prUrl} onUrl={(v) => { setPrUrl(v); setError(null); }} background={background} onBackground={setBackground} watched={watchedPrs} />
        ) : (<>
        <label style={labelStyle} htmlFor="start-goal" data-testid="start-goal-label">{goalLabel}</label>
        <textarea
          id="start-goal" data-testid="start-goal" autoFocus rows={3} value={goal} placeholder="What is it for?" style={{ ...fieldStyle, resize: "vertical" }}
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && ready) { e.preventDefault(); void start(options); } }}
        />
        </>)}
        {parent && !reviewing && (
          <fieldset style={{ border: "none", padding: 0, margin: "12px 0 0", fontSize: 12 }}>
            <legend style={{ ...labelStyle, margin: 0 }}>What its agent gets</legend>
            {([["brief", "Brief", `The agent of "${parent.name}" writes a short handoff`],
              ["fork", "Full conversation", "An independent copy, with its files and todos. It starts with as much context used"]] as const).map(([value, label, help]) => (
              <label key={value} style={{ display: "flex", gap: 8, alignItems: "baseline", padding: "3px 0", cursor: "pointer" }}>
                <input type="radio" name="start-mode" data-testid={`start-mode-${value}`} checked={mode === value} onChange={() => { setMode(value); setError(null); }} />
                <span>{label}<span style={{ color: colors.faint, marginLeft: 6, fontSize: 11 }}>{help}</span></span>
              </label>
            ))}
          </fieldset>
        )}
        {workMode === "pipeline" && (
          <div style={{ marginTop: 12 }}>
            <PipelineSetupForm templates={entries} value={setup} onChange={setSetup} mainFromGoal projects={selectableRepositories(projects).map((p) => ({ id: p.id, name: p.name }))} />
            {pipelineProblem && goal.trim() && <div data-testid="start-pipeline-problem" style={{ marginTop: 6, fontSize: 11, color: colors.yellow }}>{pipelineProblem}</div>}
          </div>
        )}
        <label style={labelStyle} htmlFor="start-topic">Topic</label>
        {templateTopic ? (
          // A monitor template's thread goes to its topic (one per source).
          <div id="start-topic" data-testid="start-template-topic" style={{ ...fieldStyle, color: colors.faint }}>{templateTopic}</div>
        ) : (
        <select id="start-topic" data-testid="start-topic" value={topic} onChange={(e) => { setTopic(e.target.value); }} style={fieldStyle}>
          {!parent && <option value="">Its own topic</option>}
          {topics.filter((t) => t.status === "active" || t.id === topicId).sort((a, b) => compareNames(a.name, b.name)).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          <option value={NEW}>New topic…</option>
        </select>
        )}
        {!templateTopic && topic === NEW && (
          <input data-testid="start-new-topic" aria-label="New topic's name" value={newTopic} placeholder="Topic name" onChange={(e) => setNewTopic(e.target.value)} style={{ ...fieldStyle, marginTop: 6 }} />
        )}
        {!reviewing && (<>
        <label style={labelStyle} htmlFor="start-place">Works in</label>
        <div style={{ display: "flex", gap: 6 }}>
          <select id="start-place" data-testid="start-place" value={currentPlace} onChange={(e) => { setPlace(e.target.value as Place); setWorktreePath(null); }} style={fieldStyle}>
            {(Object.keys(PLACE_LABELS) as Place[]).map((p) => <option key={p} value={p}>{PLACE_LABELS[p]}</option>)}
          </select>
          {currentPlace !== "folder" && (
            <select data-testid="start-repo" aria-label="Repository" value={repoId ?? ""} onChange={(e) => { setProjectId(e.target.value || null); setWorktreePath(null); }} style={fieldStyle}>
              <option value="">Choose a repository</option>
              {selectableRepositories(projects).slice().sort((a, b) => compareNames(a.name, b.name)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
        </div>
        {currentPlace === "existing" && repoId && (
          listed && listed.length === 0 ? (
            <div data-testid="start-no-worktrees" style={{ marginTop: 6, fontSize: 11, color: colors.yellow }}>This repository has no other worktrees. Choose a new worktree instead.</div>
          ) : (
            <select data-testid="start-worktree" aria-label="Worktree" value={worktreePath ?? ""} disabled={!listed} onChange={(e) => setWorktreePath(e.target.value || null)} style={{ ...fieldStyle, marginTop: 6 }}>
              {!listed && <option value="">Loading worktrees…</option>}
              {(listed ?? []).map((w) => <option key={w.path} value={w.path} title={w.path}>{worktreeLabel(w)}</option>)}
            </select>
          )
        )}
        </>)}
        {parent && !reviewing && settled && !!shown?.leftBehind && (
          <div data-testid="start-left-behind" role="status" style={{ marginTop: 10, fontSize: 11, color: colors.yellow }}>
            {shown.leftBehind} {shown.leftBehind === 1 ? "file" : "files"} with uncommitted changes will stay in &ldquo;{parent.name}&rdquo;.
          </div>
        )}
        {error && (
          <div data-testid="start-error" role="alert" style={{ marginTop: 10, fontSize: 12, color: colors.red }}>
            {missingRepo ? (
              <span data-testid="start-not-imported">
                &ldquo;{missingRepo}&rdquo; isn&apos;t one of your repositories. Import it first.
                {onImportRepo && <Button small data-testid="start-import-repo" onClick={onImportRepo} style={{ marginLeft: 8 }}>Import it</Button>}
              </span>
            ) : error.fork ? `The full conversation couldn't be copied: ${error.text} Nothing was changed.` : error.text}
            {error.fork && (
              <div style={{ marginTop: 6 }}>
                <Button small data-testid="start-brief-instead" onClick={() => { setMode("brief"); void start({ ...options, mode: "brief" }); }}>Start with a brief</Button>
              </div>
            )}
          </div>
        )}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 18 }}>
          <Button data-testid="start-cancel" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button data-testid="start-submit" type="submit" primary disabled={reviewing ? !reviewReady : !ready}>{busy ? (reviewing ? "Getting the PR…" : mode === "fork" ? "Copying…" : "Starting…") : "Start"}</Button>
        </div>
      </form>
    </Dialog>
  );
}
