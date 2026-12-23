import type { CompanionDoc } from "./doc";
import {
  isKnownSchema,
  PRESENCE_INTERVAL_MS,
  sessionTitle,
  signSession,
  type PhoneSession,
  type PublishedSessionTile,
  type PublishedLane,
  type PublishedTopic,
  type PublishedWorkstream,
} from "./protocol";
import type { CompanionStoredSession } from "../backend/types";
import { compareNames, topicRows, type Tag, type Topic } from "../domain/topics";
import type { Tile, Workstream } from "../domain/types";
import { linkRevision } from "./link-revision";

/** `laptop.lastSeenAt` is persisted this rarely, to keep document history small. */
export const LAST_SEEN_WRITE_MS = 5 * 60_000;

export interface LaptopState {
  workstreams: PublishedWorkstream[];
  lanes: PublishedLane[];
  topics: PublishedTopic[];
}

/**
 * The laptop half of the companion document (ADR 033): topics that have
 * workstreams to show, and those in exactly the sidebar's order. Tags are
 * published as `lanes`, and each workstream carries its topic's first one, so
 * a phone app from before topics still groups them (ADR 063).
 */
export function buildLaptopState(input: {
  workstreams: Workstream[];
  topics: Topic[];
  tags: Tag[];
  loadedIds: ReadonlySet<string>;
  sessionCounts: ReadonlyMap<string, number>;
  /** A Pipeline workstream's current run, as the sidebar names it (ADR 064). */
  pipelineHeadlines?: ReadonlyMap<string, string>;
}): LaptopState {
  const known = new Set(input.tags.map((tag) => tag.id));
  const visible = input.workstreams.filter((workstream) => workstream.status !== "archived");
  const rows = topicRows({ topics: input.topics, workstreams: visible, filter: "all" }).filter((row) => row.workstreams.length > 0);
  const tagIds = (topic: Topic) => topic.tag_ids.filter((id) => known.has(id));
  return {
    workstreams: rows.flatMap((row) => row.workstreams.map((workstream) => ({
      id: workstream.id,
      name: workstream.name,
      laneId: tagIds(row.topic)[0] ?? null,
      topicId: row.topic.id,
      loaded: input.loadedIds.has(workstream.id),
      sessionCount: input.sessionCounts.get(workstream.id) ?? 0,
      mode: workstream.mode ?? "conversation",
      ...(workstream.mode === "pipeline" ? { pipeline: pipelineOf(input.pipelineHeadlines?.get(workstream.id) ?? null) } : {}),
    }))),
    lanes: input.tags.slice().sort((left, right) => compareNames(left.name, right.name)).map((tag) => ({ id: tag.id, name: tag.name })),
    topics: rows.map(({ topic }) => ({ id: topic.id, name: topic.name, tagIds: tagIds(topic) })),
  };
}

function pipelineOf(headline: string | null): { headline: string | null; waiting: boolean } {
  return { headline, waiting: headline === "Waiting for you" };
}

/**
 * Makes a published list equal `wanted`, in place: an entry with the same key
 * at the same position only gets the fields that differ; others are replaced,
 * extra ones removed. Automerge keeps every write forever (and stores each
 * string character as an operation), so rewriting a whole list on every small
 * change grows the history the sync server loads on each reconnect.
 */
function syncList<T extends object>(list: T[], wanted: readonly T[], key: keyof T): void {
  const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
  for (let i = 0; i < wanted.length; i += 1) {
    const next = wanted[i];
    const current = list[i];
    if (current && current[key] === next[key]) {
      const target = current as Record<string, unknown>;
      for (const [field, value] of Object.entries(next)) {
        if (!same(target[field], value)) target[field] = JSON.parse(JSON.stringify(value ?? null)) as unknown;
      }
      for (const field of Object.keys(target)) if (!(field in next)) delete target[field];
    } else if (i < list.length) {
      list[i] = JSON.parse(JSON.stringify(next)) as T;
    } else {
      list.push(JSON.parse(JSON.stringify(next)) as T);
    }
  }
  if (list.length > wanted.length) list.splice(wanted.length, list.length - wanted.length);
}

/** Writes the state if it differs from what is published. Returns whether it wrote. */
export function publishLaptopState(doc: CompanionDoc, state: LaptopState): boolean {
  const snapshot = doc.read();
  // A newer version's document gets no writes at all (ADR 033).
  if (!isKnownSchema(snapshot)) return false;
  const current = snapshot.laptop;
  if (stableJson(current.workstreams) === stableJson(state.workstreams)
    && stableJson(current.lanes) === stableJson(state.lanes)
    && stableJson(current.topics) === stableJson(state.topics)) {
    return false;
  }
  doc.change((draft) => {
    if (!Array.isArray(draft.laptop.workstreams)) draft.laptop.workstreams = [];
    if (!Array.isArray(draft.laptop.lanes)) draft.laptop.lanes = [];
    syncList(draft.laptop.workstreams, state.workstreams, "id");
    syncList(draft.laptop.lanes, state.lanes, "id");
    if (!Array.isArray(draft.laptop.topics)) draft.laptop.topics = [];
    syncList(draft.laptop.topics, state.topics, "id");
  });
  return true;
}

/**
 * Broadcasts ephemeral presence every interval, and persists `lastSeenAt`
 * at start and then every few minutes. Returns a stop function.
 */
export function startPresence(doc: CompanionDoc): () => void {
  let lastWrite = 0;
  const tick = () => {
    const now = Date.now();
    doc.broadcast({ kind: "presence", sentAt: now });
    if ((lastWrite === 0 || now - lastWrite >= LAST_SEEN_WRITE_MS) && isKnownSchema(doc.read())) {
      lastWrite = now;
      doc.change((draft) => {
        // Checked inside the change: the document may have been upgraded since.
        if (isKnownSchema(draft)) draft.laptop.lastSeenAt = now;
      });
    }
  };
  tick();
  const timer = setInterval(tick, PRESENCE_INTERVAL_MS);
  return () => clearInterval(timer);
}

/**
 * The published form of the laptop's phone-session records (ADR 033), signed
 * with the pairing secret so the phone can tell them from anything else a
 * document writer put there.
 */
export async function buildSessions(
  stored: CompanionStoredSession[],
  workstreamNames: ReadonlyMap<string, string>,
  secret: string,
): Promise<Record<string, PhoneSession>> {
  const sessions: Record<string, PhoneSession> = {};
  for (const session of stored) {
    sessions[session.tileId] = await signSession(secret, {
      id: session.tileId,
      workstreamId: session.workstreamId,
      workstreamName: workstreamNames.get(session.workstreamId) ?? "Unknown workstream",
      requestId: session.requestId,
      title: sessionTitle(session.prompt),
      createdAt: session.createdAt,
      messages: session.messages.map((m) => ({ id: m.id, kind: m.kind, text: m.text, at: m.at })),
    });
  }
  return sessions;
}

/**
 * JSON with object keys sorted. Automerge returns a map's keys sorted, so a
 * plain `JSON.stringify` of what is published never equals the same value
 * built in insertion order, and every comparison read as "changed".
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v);
}

const canonical = (sessions: Record<string, PhoneSession> | undefined) =>
  stableJson(Object.keys(sessions ?? {}).sort().map((id) => sessions![id]));

const header = (session: PhoneSession) =>
  JSON.stringify([session.id, session.workstreamId, session.workstreamName, session.requestId, session.title, session.createdAt, session.signature]);

/**
 * Writes the sessions if they differ from what is published. Changes are made
 * in place — new messages appended, dropped ones removed — so the document's
 * history grows by what changed, not by every session each time.
 * Returns whether it wrote.
 */
export function publishSessions(doc: CompanionDoc, sessions: Record<string, PhoneSession>): boolean {
  const snapshot = doc.read();
  if (!isKnownSchema(snapshot)) return false;
  if (canonical(snapshot.sessions) === canonical(sessions)) return false;
  doc.change((draft) => {
    if (!isKnownSchema(draft)) return;
    if (!draft.sessions || typeof draft.sessions !== "object") draft.sessions = {};
    const published = draft.sessions;
    for (const id of Object.keys(published)) if (!(id in sessions)) delete published[id];
    for (const [id, session] of Object.entries(sessions)) {
      const existing = published[id];
      if (!existing || !Array.isArray(existing.messages) || header(existing) !== header(session)) {
        published[id] = JSON.parse(JSON.stringify(session)) as PhoneSession;
        continue;
      }
      const wanted = new Set(session.messages.map((m) => m.id));
      for (let i = existing.messages.length - 1; i >= 0; i -= 1) {
        if (!wanted.has(existing.messages[i]?.id)) existing.messages.splice(i, 1);
      }
      const have = new Set(existing.messages.map((m) => m.id));
      for (const message of session.messages) if (!have.has(message.id)) existing.messages.push({ ...message });
      if (stableJson(existing.messages) !== stableJson(session.messages)) {
        existing.messages.splice(0, existing.messages.length, ...session.messages.map((m) => ({ ...m })));
      }
    }
  });
  return true;
}

/** What a Periodic session tile's link revision is made from: it runs one session for life (ADR 046). */
export const periodicLink = (tileId: string) => `periodic:${tileId}`;

/**
 * Every Copilot session tile the phone may message (companion conversations),
 * and every Periodic session tile (a phone reply runs its next headless turn),
 * in the sidebar's workstream order. Only what identifies a session and says
 * whether it can be resumed: no transcript, and no Copilot session id — the
 * phone gets an opaque link revision instead.
 */
export async function buildSessionTiles(input: {
  workstreams: Workstream[];
  tilesByWorkstream: ReadonlyMap<string, Tile[]>;
  stored: CompanionStoredSession[];
}): Promise<PublishedSessionTile[]> {
  const byTile = new Map(input.stored.map((s) => [s.tileId, s]));
  const out: PublishedSessionTile[] = [];
  for (const workstream of input.workstreams) {
    if (workstream.status === "archived") continue;
    for (const tile of input.tilesByWorkstream.get(workstream.id) ?? []) {
      if (tile.tile_type !== "copilot_session" && tile.tile_type !== "periodic_session") continue;
      const config = (() => {
        try { return JSON.parse(tile.config_json || "{}") as Record<string, unknown>; } catch { return {}; }
      })();
      const sessionId = tile.tile_type === "periodic_session"
        ? periodicLink(tile.id)
        : (config.copilot_session_id || config.resume_by_id || null) as string | null;
      const summary = typeof config.session_name === "string" && config.session_name.trim() ? config.session_name : null;
      const stored = byTile.get(tile.id);
      const updated = Date.parse(tile.updated_at);
      const activity = [Number.isFinite(updated) ? updated : null, stored ? Math.max(stored.createdAt, ...stored.messages.map((m) => m.at)) : null]
        .filter((v): v is number => v !== null);
      out.push({
        tileId: tile.id,
        workstreamId: workstream.id,
        title: tile.title || "Copilot session",
        summary,
        linked: sessionId !== null,
        linkRevision: sessionId ? await linkRevision(tile.id, sessionId) : null,
        lastActivity: activity.length > 0 ? Math.max(...activity) : null,
        origin: stored?.canSend ? "phone" : "laptop",
      });
    }
  }
  return out;
}

/** Writes the session tiles if they differ from what is published. Returns whether it wrote. */
export function publishSessionTiles(doc: CompanionDoc, tiles: PublishedSessionTile[]): boolean {
  const snapshot = doc.read();
  if (!isKnownSchema(snapshot)) return false;
  if (stableJson(snapshot.laptop.tiles ?? null) === stableJson(tiles)) return false;
  doc.change((draft) => {
    if (!isKnownSchema(draft)) return;
    if (!Array.isArray(draft.laptop.tiles)) draft.laptop.tiles = [];
    syncList(draft.laptop.tiles, tiles, "tileId");
  });
  return true;
}
