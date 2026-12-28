import { useCallback, useEffect, useRef, useState } from "react";
import { ArchiveBoxIcon, LinkIcon, PencilSquareIcon, PlusIcon, XMarkIcon } from "@heroicons/react/20/solid";
import type { TopicsPort } from "../backend/topics-port";
import { compareNames, isArchived, relatives, type LogEntry, type Tag, type Topic } from "../domain/topics";
import { selectableRepositories } from "../domain/repository-visibility";
import type { Project, Workstream } from "../domain/types";
import { Button, colors, errorText, fieldStyle, TagLabel } from "./ui";

interface Props {
  topic: Topic;
  tags: Tag[];
  projects: Project[];
  /** This topic's workstreams, archived ones included. */
  workstreams: Workstream[];
  /** Every topic's, for what was started from where. */
  allWorkstreams: Workstream[];
  /** As the sidebar shows it. */
  statusOf: (workstream: Workstream) => string;
  port: TopicsPort;
  /** Something about topics changed: reload them. */
  onChanged: () => void;
  onOpenWorkstream: (id: string) => void;
  onNewWorkstream: () => void;
  onOpenLink: (url: string) => void;
  onClose: () => void;
  /** Bumped to scroll to the archived workstreams. */
  showArchivedToken?: number;
}

const NEW = "__new__";
const cardStyle = { background: colors.mantle, border: `1px solid ${colors.line}`, borderRadius: 6, padding: "4px 12px" } as const;
const rowStyle = { display: "flex", alignItems: "center", gap: 10, padding: "7px 0", borderBottom: `1px solid ${colors.line}`, fontSize: 12 } as const;

function day(createdAt: string): string {
  const seconds = Number(createdAt);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
}

/** Everything about one topic (ADR 063): what is known, what is going on, and what it uses. */
export function TopicPage({ topic, tags, projects, workstreams, allWorkstreams, statusOf, port, onChanged, onOpenWorkstream, onNewWorkstream, onOpenLink, onClose, showArchivedToken = 0 }: Props) {
  const [log, setLog] = useState<LogEntry[]>([]);
  const [text, setText] = useState("");
  const [replaces, setReplaces] = useState("");
  const [erasing, setErasing] = useState<number | null>(null);
  const [name, setName] = useState(topic.name);
  const [naming, setNaming] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const [link, setLink] = useState({ title: "", url: "" });
  /** The name being typed for a new tag; `null` when not adding one. */
  const [newTag, setNewTag] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const archivedRef = useRef<HTMLHeadingElement>(null);

  const reload = useCallback(() => port.listLog(topic.id).then(setLog).catch((e: unknown) => setError(errorText(e))), [port, topic.id]);
  // An agent may add to it while the page is open.
  useEffect(() => { void reload(); }, [reload, topic.log_count]);
  useEffect(() => setName(topic.name), [topic.name]);
  useEffect(() => { if (showArchivedToken) archivedRef.current?.scrollIntoView?.({ block: "start" }); }, [showArchivedToken]);

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
      onChanged();
      await reload();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    }
  };
  const active = workstreams.filter((w) => !isArchived(w)).sort((a, b) => compareNames(a.name, b.name));
  const finished = workstreams.filter(isArchived).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const repos = topic.project_ids.map((id) => projects.find((p) => p.id === id)).filter((p): p is Project => !!p);
  const otherTags = tags.filter((t) => !topic.tag_ids.includes(t.id)).sort((a, b) => compareNames(a.name, b.name));
  const family = (ws: Workstream) => {
    const { parent, children } = relatives(ws, allWorkstreams);
    const open = (other: Workstream) => (
      <button key={other.id} type="button" data-testid={`topic-related-${ws.id}-${other.id}`} onClick={() => onOpenWorkstream(other.id)} style={{ background: "none", border: "none", color: colors.blue, cursor: "pointer", font: "inherit", padding: 0, marginRight: 8 }}>{other.name}</button>
    );
    if (!parent && children.length === 0) return null;
    return (
      <div style={{ fontSize: 10, color: colors.faint, marginTop: 2 }}>
        {parent && <>Started from {open(parent)}</>}
        {children.length > 0 && <>Started {children.map(open)}</>}
      </div>
    );
  };
  const heading = (label: string) => <h2 style={{ fontSize: 12, fontWeight: 600, color: colors.dim, margin: "22px 0 8px" }}>{label}</h2>;

  return (
    <div data-testid="topic-page" style={{ position: "absolute", inset: 0, zIndex: 40, background: colors.base, color: colors.text, overflowY: "auto" }}>
      <div style={{ maxWidth: 820, margin: "0 auto", padding: "20px 28px 48px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", background: colors.mantle, border: `1px solid ${naming ? colors.blue : colors.edge}`, borderRadius: 5, paddingRight: 6 }}>
          <input
            ref={nameRef} title="Rename the topic: Enter saves, Escape undoes" onFocus={() => setNaming(true)}
            data-testid="topic-name" aria-label="Topic name" value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { setName(topic.name); } }}
            onBlur={() => { setNaming(false); if (name.trim() && name.trim() !== topic.name) void run(() => port.rename(topic.id, name)); else setName(topic.name); }}
            style={{ flex: 1, minWidth: 0, background: "transparent", border: "none", outline: "none", color: "inherit", font: "inherit", fontSize: 20, fontWeight: 600, padding: "3px 8px" }}
          />
          {!naming && (
            <button type="button" data-testid="topic-rename" aria-label="Rename topic" title="Rename topic" onClick={() => { nameRef.current?.focus(); nameRef.current?.select(); }} style={{ background: "none", border: "none", color: colors.dim, cursor: "pointer", display: "flex", padding: 2 }}>
              <PencilSquareIcon style={{ width: 15, height: 15 }} />
            </button>
          )}
          </div>
          <Button primary data-testid="topic-new-workstream" onClick={onNewWorkstream}>New workstream</Button>
          {active.length === 0 && (
            <Button data-testid="topic-archive" onClick={() => void run(() => port.setArchived(topic.id, topic.status === "active"))}>
              {topic.status === "active" ? "Archive topic" : "Restore topic"}
            </Button>
          )}
          <button type="button" data-testid="topic-close" aria-label="Close topic page" title="Close" onClick={onClose} style={{ background: "none", border: "none", color: colors.dim, cursor: "pointer", display: "flex" }}>
            <XMarkIcon style={{ width: 18, height: 18 }} />
          </button>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginTop: 6, paddingLeft: 4 }}>
          {topic.tag_ids.map((id) => tags.find((t) => t.id === id)).filter((t): t is Tag => !!t).map((tag) => (
            <TagLabel key={tag.id} tag={tag} onRemove={() => void run(() => port.setTags(topic.id, topic.tag_ids.filter((t) => t !== tag.id)))} />
          ))}
          <select
            data-testid="topic-add-tag" aria-label="Add a tag" value="" style={{ ...fieldStyle, width: "auto", fontSize: 11, padding: "1px 4px" }}
            onChange={(e) => {
              const chosen = e.target.value;
              if (chosen !== NEW) { void run(() => port.setTags(topic.id, [...topic.tag_ids, chosen])); return; }
              setNewTag("");
            }}
          >
            <option value="">Add tag</option>
            {otherTags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            <option value={NEW}>New tag…</option>
          </select>
          {newTag !== null && (
            <input
              data-testid="topic-new-tag" aria-label="New tag's name" autoFocus value={newTag} placeholder="Tag name" onChange={(e) => setNewTag(e.target.value)} onBlur={() => setNewTag(null)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setNewTag(null);
                if (e.key !== "Enter" || !newTag.trim()) return;
                setNewTag(null);
                void run(async () => { const tag = await port.createTag(newTag); await port.setTags(topic.id, [...topic.tag_ids, tag.id]); });
              }}
              style={{ ...fieldStyle, width: 120, fontSize: 11, padding: "1px 6px" }}
            />
          )}
        </div>
        {error && <div role="alert" data-testid="topic-error" style={{ marginTop: 10, fontSize: 12, color: colors.red }}>{error}</div>}

        {heading("Log: every new workstream here starts with the current entries")}
        <div style={cardStyle} data-testid="topic-log">
          <form
            style={{ display: "flex", gap: 6, padding: "8px 0", alignItems: "flex-start" }}
            onSubmit={(e) => {
              e.preventDefault();
              if (!text.trim()) return;
              void run(() => port.addLog(topic.id, text, replaces ? Number(replaces) : null)).then((ok) => { if (ok) { setText(""); setReplaces(""); } });
            }}
          >
            <textarea data-testid="log-text" aria-label="New log entry" rows={2} value={text} placeholder="Something to remember. It can't be edited later." onChange={(e) => setText(e.target.value)} style={{ ...fieldStyle, resize: "vertical" }} />
            <select data-testid="log-replaces" aria-label="Replaces" value={replaces} onChange={(e) => setReplaces(e.target.value)} style={{ ...fieldStyle, width: 130 }}>
              <option value="">Replaces nothing</option>
              {log.filter((e) => !e.erased && e.replaced_by === null).reverse().map((e) => <option key={e.number} value={e.number}>Replaces #{e.number}</option>)}
            </select>
            <Button type="submit" data-testid="log-add" disabled={!text.trim()}>Add</Button>
          </form>
          {log.length === 0 && <div style={{ ...rowStyle, border: "none", color: colors.faint }}>Nothing yet. You can also ask any workstream&rsquo;s agent here to add something.</div>}
          {log.slice().reverse().map((entry) => {
            const old = entry.erased || entry.replaced_by !== null;
            return (
              <div key={entry.number} data-testid={`log-entry-${entry.number}`} data-current={!old} style={{ ...rowStyle, alignItems: "flex-start", opacity: old ? 0.5 : 1 }}>
                <span style={{ color: colors.faint, width: 28, flexShrink: 0 }}>#{entry.number}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontStyle: entry.erased ? "italic" : undefined }}>{entry.erased ? "Erased" : entry.text}</div>
                  <div style={{ fontSize: 10, color: colors.faint, marginTop: 2 }}>
                    {[entry.author_name ?? "You", day(entry.created_at), entry.replaces !== null && `replaces #${entry.replaces}`, entry.replaced_by !== null && `replaced by #${entry.replaced_by}`].filter(Boolean).join(" · ")}
                  </div>
                </div>
                {!entry.erased && (erasing === entry.number ? (
                  <span style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 11, color: colors.dim }}>
                    Erase for good?
                    <Button small danger data-testid={`log-erase-confirm-${entry.number}`} onClick={() => { setErasing(null); void run(() => port.eraseLog(topic.id, entry.number)); }}>Erase</Button>
                    <Button small onClick={() => setErasing(null)}>Keep</Button>
                  </span>
                ) : (
                  <Button small data-testid={`log-erase-${entry.number}`} style={{ color: colors.faint, borderColor: "transparent" }} onClick={() => setErasing(entry.number)}>Erase…</Button>
                ))}
              </div>
            );
          })}
        </div>

        {heading("Active workstreams")}
        <div style={cardStyle} data-testid="topic-active">
          {active.length === 0 && <div style={{ ...rowStyle, border: "none", color: colors.faint }}>None right now.</div>}
          {active.map((ws) => (
            <div key={ws.id} style={rowStyle}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <button type="button" data-testid={`topic-open-${ws.id}`} onClick={() => onOpenWorkstream(ws.id)} style={{ background: "none", border: "none", color: colors.blue, cursor: "pointer", font: "inherit", padding: 0, textAlign: "left" }}>{ws.name}</button>
                {family(ws)}
              </div>
              <span data-testid={`topic-status-${ws.id}`} style={{ color: colors.dim }}>{statusOf(ws)}</span>
            </div>
          ))}
        </div>

        <h2 ref={archivedRef} style={{ fontSize: 12, fontWeight: 600, color: colors.dim, margin: "22px 0 8px", display: "flex", gap: 6, alignItems: "center" }}>
          <ArchiveBoxIcon style={{ width: 13, height: 13 }} /> Archived workstreams
        </h2>
        <div style={cardStyle} data-testid="topic-archived">
          {finished.length === 0 && <div style={{ ...rowStyle, border: "none", color: colors.faint }}>None.</div>}
          {finished.map((ws) => (
            <div key={ws.id} style={rowStyle}>
              <span style={{ flex: 1, minWidth: 0 }}>{ws.name}{ws.outcome && <span style={{ color: colors.dim }}> · {ws.outcome}</span>}{family(ws)}</span>
              <Button small data-testid={`topic-reopen-${ws.id}`} onClick={() => onOpenWorkstream(ws.id)}>Reopen</Button>
            </div>
          ))}
        </div>

        {heading("Repositories: the default is where new workstreams work")}
        <div style={cardStyle} data-testid="topic-repos">
          {repos.map((repo) => (
            <div key={repo.id} style={rowStyle}>
              <label style={{ display: "flex", gap: 8, flex: 1, alignItems: "center", minWidth: 0 }}>
                <input type="radio" name="topic-default-repo" data-testid={`topic-default-repo-${repo.id}`} checked={topic.default_project_id === repo.id} onChange={() => void run(() => port.setDefaultRepo(topic.id, repo.id))} />
                {repo.name}
                <span style={{ color: colors.faint, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{repo.directory}</span>
              </label>
              <Button small aria-label={`Remove ${repo.name}`} onClick={() => void run(() => port.setRepos(topic.id, topic.project_ids.filter((id) => id !== repo.id)))}>Remove</Button>
            </div>
          ))}
          <div style={{ ...rowStyle, border: "none" }}>
            <select data-testid="topic-add-repo" aria-label="Add a repository" value="" onChange={(e) => { const id = e.target.value; if (id) void run(() => (topic.default_project_id ? port.setRepos(topic.id, [...topic.project_ids, id]) : port.setDefaultRepo(topic.id, id))); }} style={{ ...fieldStyle, width: "auto" }}>
              <option value="">Add a repository</option>
              {selectableRepositories(projects).filter((p) => !topic.project_ids.includes(p.id)).sort((a, b) => compareNames(a.name, b.name)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        </div>

        {heading("Links")}
        <div style={cardStyle} data-testid="topic-links">
          {topic.links.map((l) => (
            <div key={l.id} style={rowStyle}>
              <LinkIcon style={{ width: 13, height: 13, color: colors.faint, flexShrink: 0 }} />
              <button type="button" onClick={() => onOpenLink(l.url)} title={l.url} style={{ background: "none", border: "none", color: colors.blue, cursor: "pointer", font: "inherit", padding: 0, flex: 1, minWidth: 0, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis" }}>{l.title}</button>
              <Button small aria-label={`Remove link ${l.title}`} onClick={() => void run(() => port.removeLink(l.id))}>Remove</Button>
            </div>
          ))}
          <form style={{ display: "flex", gap: 6, padding: "8px 0" }} onSubmit={(e) => { e.preventDefault(); void run(() => port.addLink(topic.id, link.title, link.url)).then((ok) => { if (ok) setLink({ title: "", url: "" }); }); }}>
            <input aria-label="Link title" data-testid="link-title" placeholder="Title" value={link.title} onChange={(e) => setLink({ ...link, title: e.target.value })} style={{ ...fieldStyle, width: 180 }} />
            <input aria-label="Link address" data-testid="link-url" placeholder="https://" value={link.url} onChange={(e) => setLink({ ...link, url: e.target.value })} style={fieldStyle} />
            <Button type="submit" data-testid="link-add" disabled={!link.url.trim()} aria-label="Add link"><PlusIcon style={{ width: 13, height: 13 }} /></Button>
          </form>
        </div>
      </div>
    </div>
  );
}
