/**
 * Workstreams companion protocol (ADR 033).
 *
 * SHARED VERBATIM with the `workstreams-companion` repository: copy this file
 * and `fixtures.json` unchanged, and keep both repositories' tests passing
 * against the same fixtures. It must stay dependency-free (WebCrypto only), so
 * it runs in the Workstreams webview, the Android webview, Node and jsdom.
 */

/**
 * Major version of the document format. Bump only for breaking changes.
 * Version 2 (2026-11) stores every string as one immutable value instead of a
 * character-by-character text, so the document's history no longer grows by
 * every character written. Both versions are read; new documents are v2.
 */
export const SCHEMA_VERSION = 2;
const KNOWN_SCHEMAS: readonly number[] = [1, 2];

/**
 * The version written into every signed canonical form. It names the signing
 * format, not the document format, so a signature means the same in a v1 and
 * a v2 document.
 */
export const SIGNED_FORMAT = 1;

/** A request older than this is never executed. */
export const REQUEST_TTL_MS = 5 * 60_000;
/** How far ahead of the laptop's clock a request's timestamp may be. */
export const CLOCK_SKEW_MS = 60_000;
/** The laptop broadcasts presence this often. */
export const PRESENCE_INTERVAL_MS = 10_000;
/** The laptop counts as online if presence arrived within this window. */
export const PRESENCE_TIMEOUT_MS = 30_000;

export const MAX_NAME_LENGTH = 120;
export const MAX_PROMPT_LENGTH = 20_000;

export type RequestKind = "load" | "create" | "session" | "message";

export interface LoadArgs { workstreamId: string }
export interface CreateArgs { name: string; prompt?: string }
export interface SessionArgs { workstreamId: string; prompt: string }
/**
 * Continue an existing session: the laptop stops it and resumes the same
 * Copilot session in the same tile with `prompt`. `linkRevision` is the
 * opaque revision the phone was shown for that tile; a tile linked to another
 * session since refuses the message.
 */
export interface MessageArgs { workstreamId: string; tileId: string; linkRevision: string; prompt: string }

export type RequestArgs = LoadArgs | CreateArgs | SessionArgs | MessageArgs;

export interface RequestOutcome {
  status: "running" | "done" | "failed";
  /** ms epoch, laptop clock. */
  at: number;
  error?: string;
  /** For create: the id of the workstream that was made. */
  workstreamId?: string;
}

export interface CompanionRequest {
  id: string;
  kind: RequestKind;
  args: RequestArgs;
  /** ms epoch, phone clock. */
  createdAt: number;
  /** HMAC-SHA256 hex of `canonicalRequest`, keyed with the pairing secret. */
  signature: string;
  outcome?: RequestOutcome;
}

export type UnsignedRequest = Omit<CompanionRequest, "signature" | "outcome">;

export interface PublishedWorkstream {
  id: string;
  name: string;
  /** Its topic's first tag, for phone apps from before topics (ADR 063). */
  laneId: string | null;
  /** The topic it is in. Missing from a laptop from before topics. */
  topicId?: string;
  loaded: boolean;
  sessionCount: number;
  /** How it is worked on (ADR 064). Missing from a laptop from before modes. */
  mode?: "conversation" | "pairing" | "pipeline";
  /** A Pipeline workstream's run: its step, or "Waiting for you"; null when none is going. */
  pipeline?: { headline: string | null; waiting: boolean };
}

/** A tag. Published as `lanes`, its name from before topics. */
export interface PublishedLane { id: string; name: string }

/** A topic with workstreams to show (ADR 063), in the laptop's order. */
export interface PublishedTopic { id: string; name: string; tagIds: string[] }

/**
 * A Copilot session tile on the laptop, phone- or laptop-started, that the
 * phone may message. No transcript: what it is, whether it can be resumed,
 * and when it last changed.
 */
export interface PublishedSessionTile {
  tileId: string;
  workstreamId: string;
  title: string;
  /** The Copilot session's one-line summary, when known. */
  summary: string | null;
  /** Linked to a Copilot session, so it can be resumed. */
  linked: boolean;
  /** Opaque; changes when the tile is linked to another session. Null when unlinked. */
  linkRevision: string | null;
  /** ms epoch, laptop clock. */
  lastActivity: number | null;
  /** Who started it. A laptop session becomes "phone" once the phone messages it. */
  origin: "phone" | "laptop";
}

export interface CompanionDocument {
  schemaVersion: number;
  laptop: {
    workstreams: PublishedWorkstream[];
    lanes: PublishedLane[];
    /** Optional and additive at schema version 2 (ADR 063). */
    topics?: PublishedTopic[];
    /** ms epoch; written every few minutes for the "last seen" text. */
    lastSeenAt: number | null;
    /** Copilot session tiles the phone may message. Optional and additive at schema version 1. */
    tiles?: PublishedSessionTile[];
  };
  requests: Record<string, CompanionRequest>;
  /**
   * Sessions the phone started, with what their agents sent back. Optional
   * and additive at schema version 1: older phones ignore it. Written only
   * by the laptop.
   */
  sessions?: Record<string, PhoneSession>;
  /**
   * Set once, when the laptop retires this document for a fresh one (schema
   * 2). Signed with the pairing secret: the phone follows it only if it
   * verifies, so a document writer cannot redirect the phone.
   */
  movedTo?: MovedTo;
}

/** Where a retired document's successor lives. */
export interface MovedTo {
  /** The successor's automerge URL. */
  doc: string;
  /** ms epoch, laptop clock. */
  at: number;
  /** HMAC-SHA256 hex of `canonicalMove`, by the laptop with the pairing secret. */
  signature: string;
}

/** Ephemeral presence message (never stored in the document). */
export interface PresenceMessage { kind: "presence"; sentAt: number }

export function emptyDocument(): CompanionDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    laptop: { workstreams: [], lanes: [], lastSeenAt: null },
    requests: {},
  };
}

export function isKnownSchema(doc: { schemaVersion?: unknown }): boolean {
  return typeof doc.schemaVersion === "number" && KNOWN_SCHEMAS.includes(doc.schemaVersion);
}

/** Whether strings written to this document must be immutable values (v2 and later). */
export function usesImmutableStrings(doc: { schemaVersion?: unknown }): boolean {
  return typeof doc.schemaVersion === "number" && doc.schemaVersion >= 2;
}

// ── Shape ──────────────────────────────────────────────────────────────

const ALLOWED_ARGS: Record<RequestKind, { required: string[]; optional: string[] }> = {
  load: { required: ["workstreamId"], optional: [] },
  create: { required: ["name"], optional: ["prompt"] },
  session: { required: ["workstreamId", "prompt"], optional: [] },
  message: { required: ["workstreamId", "tileId", "linkRevision", "prompt"], optional: [] },
};

export type ParseResult = { ok: true; request: UnsignedRequest } | { ok: false; reason: string };

/** Validates the shape of an untrusted request; never trusts the document. */
export function parseRequest(raw: unknown): ParseResult {
  const fail = (reason: string): ParseResult => ({ ok: false, reason });
  if (!raw || typeof raw !== "object") return fail("not an object");
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 100) return fail("bad id");
  // Own properties only: `"constructor" in ALLOWED_ARGS` is true.
  if (typeof r.kind !== "string" || !Object.prototype.hasOwnProperty.call(ALLOWED_ARGS, r.kind)) return fail("unknown kind");
  if (typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) return fail("bad createdAt");
  if (!r.args || typeof r.args !== "object" || Array.isArray(r.args)) return fail("bad args");
  const kind = r.kind as RequestKind;
  const args = r.args as Record<string, unknown>;
  const { required, optional } = ALLOWED_ARGS[kind];
  for (const key of Object.keys(args)) {
    if (args[key] === undefined) continue;
    if (!required.includes(key) && !optional.includes(key)) return fail(`unexpected argument ${key}`);
    if (typeof args[key] !== "string") return fail(`${key} must be text`);
  }
  for (const key of required) {
    if (typeof args[key] !== "string" || (args[key] as string).trim() === "") return fail(`missing ${key}`);
  }
  if (typeof args.name === "string" && args.name.trim().length > MAX_NAME_LENGTH) return fail("name too long");
  if (typeof args.prompt === "string" && args.prompt.length > MAX_PROMPT_LENGTH) return fail("prompt too long");
  return {
    ok: true,
    request: { id: r.id, kind, args: args as unknown as RequestArgs, createdAt: r.createdAt },
  };
}

// ── Canonical form and signing ─────────────────────────────────────────

function sortedArgs(args: RequestArgs): Record<string, string> {
  const source = args as unknown as Record<string, string | undefined>;
  const out: Record<string, string> = {};
  for (const key of Object.keys(source).sort()) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The exact bytes that are signed: version, id, kind, sorted args, time. */
export function canonicalRequest(request: UnsignedRequest): string {
  return JSON.stringify([SIGNED_FORMAT, request.id, request.kind, sortedArgs(request.args), request.createdAt]);
}

function base64urlDecode(text: string): Uint8Array {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const binary = atob(base64);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  const raw = base64urlDecode(secret);
  return globalThis.crypto.subtle.importKey(
    "raw",
    raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function signRequest(secret: string, request: UnsignedRequest): Promise<string> {
  const key = await hmacKey(secret);
  return hex(await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonicalRequest(request))));
}

/** Compares without exiting early, so timing does not reveal a prefix match. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ── The gate every request passes before it is executed ────────────────

export type RejectReason =
  | "invalid"
  | "not-paired"
  | "unsigned"
  | "bad-signature"
  | "expired"
  | "from-the-future"
  | "already-handled";

export type CheckResult = { ok: true } | { ok: false; reason: RejectReason };

export function isFresh(createdAt: number, now: number): boolean {
  return now - createdAt <= REQUEST_TTL_MS && createdAt - now <= CLOCK_SKEW_MS;
}

/**
 * Whether the laptop may execute this request now. Order matters: a request
 * that already has an outcome is never re-examined, and shape is checked
 * before the signature so nothing malformed reaches the HMAC.
 */
export async function checkRequest(
  request: CompanionRequest,
  options: { secret: string; now: number },
): Promise<CheckResult> {
  const reject = (reason: RejectReason): CheckResult => ({ ok: false, reason });
  if (request?.outcome) return reject("already-handled");
  const parsed = parseRequest(request);
  if (!parsed.ok) return reject("invalid");
  if (!options.secret) return reject("not-paired");
  if (typeof request.signature !== "string" || request.signature === "") return reject("unsigned");
  const expected = await signRequest(options.secret, parsed.request);
  if (!constantTimeEqual(expected, request.signature)) return reject("bad-signature");
  if (options.now - parsed.request.createdAt > REQUEST_TTL_MS) return reject("expired");
  if (parsed.request.createdAt - options.now > CLOCK_SKEW_MS) return reject("from-the-future");
  return { ok: true };
}

/** Human-readable text for a rejection, written into the request's outcome. */
export function rejectMessage(reason: RejectReason): string {
  switch (reason) {
    case "invalid": return "The request was malformed.";
    case "not-paired": return "Workstreams has no paired phone. Pair again from its settings.";
    case "unsigned": return "The request was not signed.";
    case "bad-signature": return "The request was not signed by the paired phone. Pair again.";
    case "expired": return "The request is too old; Workstreams was not reachable in time.";
    case "from-the-future": return "The phone's clock is ahead of the laptop's. Check the date and time.";
    case "already-handled": return "The request was already handled.";
  }
}

// ── Presence ───────────────────────────────────────────────────────────

export function isLaptopOnline(lastPresenceAt: number | null, now: number): boolean {
  return lastPresenceAt !== null && now - lastPresenceAt <= PRESENCE_TIMEOUT_MS;
}

// ── Lane colours (derived, never stored) ───────────────────────────────

/**
 * The Workstreams sidebar's lane palette and hash, copied exactly
 * (`src/domain/work-lanes.ts`), so a lane is the same colour on both screens.
 * A test in the Workstreams repo pins the two together.
 */
export const LANE_COLORS = ["#89b4fa", "#a6e3a1", "#f9e2af", "#cba6f7", "#fab387", "#f38ba8"] as const;
/** Colour for a workstream with no lane. */
export const NO_LANE_COLOR = "#45475a";

export function laneColor(laneId: string | null | undefined): string {
  if (!laneId) return NO_LANE_COLOR;
  let hash = 0;
  for (let index = 0; index < laneId.length; index += 1) {
    hash = (hash << 5) - hash + laneId.charCodeAt(index);
    hash |= 0;
  }
  return LANE_COLORS[Math.abs(hash) % LANE_COLORS.length];
}

// ── Pairing ────────────────────────────────────────────────────────────

const DOC_URL = /^automerge:[1-9A-HJ-NP-Za-km-z]+$/;

export interface Pairing { doc: string; secret: string }

export function generateSecret(): string {
  return base64urlEncode(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

/** The QR code payload. */
export function encodePairing(pairing: Pairing): string {
  return JSON.stringify({ v: 1, doc: pairing.doc, secret: pairing.secret });
}

export function decodePairing(text: string): Pairing | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed?.v !== 1) return null;
    if (typeof parsed.doc !== "string" || !DOC_URL.test(parsed.doc)) return null;
    if (typeof parsed.secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(parsed.secret)) return null;
    return { doc: parsed.doc, secret: parsed.secret };
  } catch {
    return null;
  }
}

// ── Rotation ───────────────────────────────────────────────────────────

/**
 * How long the laptop still answers a retired document's requests. The phone
 * waits at most this long for its own requests there before following.
 */
export const RETIRED_GRACE_MS = 10 * 60_000;

/** The exact bytes signed for a move: bound to the retired document and its successor. */
export function canonicalMove(from: string, to: string, at: number): string {
  return JSON.stringify([SIGNED_FORMAT, "moved", from, to, at]);
}

/** Signs the pointer the laptop writes into a document it retires. */
export async function signMove(secret: string, from: string, to: string, at: number): Promise<MovedTo> {
  const key = await hmacKey(secret);
  const signature = hex(await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonicalMove(from, to, at))));
  return { doc: to, at, signature };
}

/**
 * The successor of `fromUrl`, if the document carries a pointer the paired
 * laptop signed for exactly this document; otherwise null.
 */
export async function verifyMove(doc: CompanionDocument, fromUrl: string, secret: string): Promise<string | null> {
  const moved = doc?.movedTo as Partial<MovedTo> | undefined;
  if (!secret || !moved || typeof moved !== "object") return null;
  if (typeof moved.doc !== "string" || !DOC_URL.test(moved.doc) || moved.doc === fromUrl) return null;
  if (typeof moved.at !== "number" || !Number.isFinite(moved.at) || typeof moved.signature !== "string") return null;
  const key = await hmacKey(secret);
  const expected = hex(await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonicalMove(fromUrl, moved.doc, moved.at))));
  return constantTimeEqual(expected, moved.signature) ? moved.doc : null;
}

// ── Immutable strings ──────────────────────────────────────────────────

/** How a document stores immutable strings; Automerge's `ImmutableString`, passed in to keep this module dependency-free. */
export interface ImmutableStrings {
  make(value: string): unknown;
  is(value: unknown): boolean;
  text(value: unknown): string;
}

/** List methods that write: their inserted values are wrapped. */
const LIST_INSERTS: Record<string, (args: unknown[], wrap: (v: unknown) => unknown) => unknown[]> = {
  push: (args, wrap) => args.map(wrap),
  unshift: (args, wrap) => args.map(wrap),
  splice: (args, wrap) => (args.length <= 2 ? args : [args[0], args[1], ...args.slice(2).map(wrap)]),
  insertAt: (args, wrap) => [args[0], ...args.slice(1).map(wrap)],
  fill: (args, wrap) => [wrap(args[0]), ...args.slice(1)],
};
/** List methods that write without inserting anything. */
const LIST_REMOVES = new Set<PropertyKey>(["pop", "shift", "reverse", "sort", "copyWithin", "deleteAt"]);

/**
 * A view of a draft in which every string written, at any depth, becomes an
 * immutable value, and every immutable value read comes back as plain text,
 * so writers stay unaware of the encoding (schema 2). Reading list methods
 * (`map`, `find`, iteration, …) see the same unwrapped view.
 */
export function immutableWriter<T extends object>(draft: T, strings: ImmutableStrings): T {
  const wrap = (value: unknown): unknown => {
    if (typeof value === "string") return strings.make(value);
    if (value === null || typeof value !== "object" || strings.is(value)) return value;
    if (Array.isArray(value)) return value.map(wrap);
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, wrap(v)]));
  };
  const read = (value: unknown): unknown => {
    if (strings.is(value)) return strings.text(value);
    return value !== null && typeof value === "object" ? view(value) : value;
  };
  // The proxy's own target is a plain stand-in, never the draft: the engine
  // checks every trapped read against its target's own properties, and on an
  // Automerge list that check (`getOwnPropertyDescriptor("splice")`) is a
  // document read that throws. Every trap forwards to the real object.
  const view = (real: object): object => {
    const list = Array.isArray(real);
    const items = real as unknown[];
    // Chainable list writes (`insertAt`) return the list itself: hand back this view, not the raw draft.
    const result = (value: unknown): unknown => (value === real ? proxy : Array.isArray(value) ? value.map(read) : read(value));
    const proxy: object = new Proxy(list ? [] : {}, {
      get(_, prop) {
        if (prop === "toJSON") return undefined;
        const value = Reflect.get(real, prop);
        if (typeof value !== "function") return read(value);
        if (!list) return (value as (...a: unknown[]) => unknown).bind(real);
        const call = (args: unknown[]) => (real as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop](...args);
        const insert = typeof prop === "string" ? LIST_INSERTS[prop] : undefined;
        if (insert) return (...args: unknown[]) => result(call(insert(args, wrap)));
        if (LIST_REMOVES.has(prop)) return (...args: unknown[]) => result(call(args));
        const standard = (Array.prototype as unknown as Record<PropertyKey, unknown>)[prop];
        return (...args: unknown[]) => {
          const elements = Array.from({ length: items.length }, (_, i) => read(items[i]));
          return typeof standard === "function"
            ? (standard as (...a: unknown[]) => unknown).apply(elements, args)
            : call(args);
        };
      },
      set(_, prop, value) {
        return Reflect.set(real, prop, wrap(value));
      },
      deleteProperty(_, prop) {
        return Reflect.deleteProperty(real, prop);
      },
      has(_, prop) {
        return Reflect.has(real, prop);
      },
      ownKeys() {
        // Automerge's list proxy reports only `length`; enumerate the indices.
        if (list) return [...Array.from({ length: items.length }, (_, i) => String(i)), "length"];
        return Reflect.ownKeys(real);
      },
      getOwnPropertyDescriptor(stand, prop) {
        if (list && prop === "length") return { value: items.length, writable: true, enumerable: false, configurable: false };
        if (list && typeof prop === "string" && /^\d+$/.test(prop)) {
          return Number(prop) < items.length ? { value: read(items[Number(prop)]), writable: true, enumerable: true, configurable: true } : undefined;
        }
        const own = Reflect.getOwnPropertyDescriptor(real, prop);
        if (!own) return undefined;
        void stand;
        return { value: read((real as Record<PropertyKey, unknown>)[prop]), writable: true, enumerable: own.enumerable ?? true, configurable: true };
      },
    });
    return proxy;
  };
  return view(draft) as T;
}

// ── Phone sessions and messages ────────────────────────────────────────

export const MAX_MESSAGE_LENGTH = 20_000;
export const MAX_MESSAGES_PER_SESSION = 200;
/** A session goes this long after its last message (or its start) before it is pruned. */
export const SESSION_RETENTION_MS = 3 * 24 * 60 * 60_000;
const MAX_TITLE_LENGTH = 120;

/**
 * `progress` and `result` come from the session's agent; `prompt` is what you
 * sent from the phone, recorded and signed by the laptop.
 */
export type MessageKind = "progress" | "result" | "prompt";

export interface SessionMessage {
  id: string;
  kind: MessageKind;
  /** Markdown. Render it as text: never as HTML. */
  text: string;
  /** ms epoch, laptop clock. */
  at: number;
  /** HMAC-SHA256 hex of `canonicalMessage`, by the laptop with the pairing secret. */
  signature: string;
}

/** A Copilot session started from the phone, keyed by its tile id. */
export interface PhoneSession {
  id: string;
  workstreamId: string;
  workstreamName: string;
  requestId: string;
  title: string;
  createdAt: number;
  messages: SessionMessage[];
  /** HMAC-SHA256 hex of `canonicalSession`, by the laptop with the pairing secret. */
  signature: string;
}

/** Appended to a prompt when the phone asks for the result. */
export const RESULT_SUFFIX = "\n\nWhen you are done, use the companion-reply skill to send me the result.";

export function withResultRequest(prompt: string, askForResult: boolean): string {
  return askForResult ? prompt.trimEnd() + RESULT_SUFFIX : prompt;
}

export const ARTIFACT_SUFFIX = "\n\nUse the ws-artifact skill: if an HTML artifact is requested, follow its instructions to create and publish it in alejandroechev/workstreams-artifacts on GitHub Pages, and include the published link in your reply. Publish only content safe for the public web; never include secrets or private source material.";

export function withArtifactRequest(prompt: string, publishArtifacts: boolean): string {
  return publishArtifacts && prompt.trim() !== "" ? prompt.trimEnd() + ARTIFACT_SUFFIX : prompt;
}

export function sessionTitle(prompt: string): string {
  const line = prompt.split("\n").map((l) => l.trim()).find((l) => l !== "");
  return line ? line.slice(0, MAX_TITLE_LENGTH) : "Untitled session";
}

const isString = (value: unknown): value is string => typeof value === "string";
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseMessage(raw: unknown): SessionMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (!isString(m.id) || (m.kind !== "progress" && m.kind !== "result" && m.kind !== "prompt") || !isString(m.text) || !isTime(m.at) || !isString(m.signature)) return null;
  if (m.text.length > MAX_MESSAGE_LENGTH) return null;
  return { id: m.id, kind: m.kind, text: m.text, at: m.at, signature: m.signature };
}

function parseSession(raw: unknown, key: string): PhoneSession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (s.id !== key || !isString(s.workstreamId) || !isString(s.workstreamName) || !isString(s.requestId)
    || !isString(s.title) || !isTime(s.createdAt) || !Array.isArray(s.messages) || !isString(s.signature)) return null;
  const messages = s.messages.map(parseMessage).filter((m): m is SessionMessage => m !== null);
  return {
    id: key, workstreamId: s.workstreamId, workstreamName: s.workstreamName, requestId: s.requestId,
    title: s.title, createdAt: s.createdAt, messages, signature: s.signature,
  };
}

/**
 * The published sessions, newest first, by shape only. Nothing in the
 * document is trusted: malformed sessions and messages are dropped, and a
 * document from another version yields nothing. Pass the result through
 * `verifySessions` before showing it: anyone holding the document URL can
 * write a well-formed session.
 */
export function readSessions(doc: CompanionDocument): PhoneSession[] {
  if (!isKnownSchema(doc)) return [];
  const raw = doc.sessions;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw)
    .map(([key, value]) => parseSession(value, key))
    .filter((s): s is PhoneSession => s !== null)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Per turn: working while your latest prompt has no result after it. A
 * session with no recorded prompt, which predates prompt recording, is idle
 * once it has any result.
 */
export function sessionStatus(session: PhoneSession): "working" | "idle" {
  let lastPrompt = -1;
  session.messages.forEach((m, i) => { if (m.kind === "prompt") lastPrompt = i; });
  const after = lastPrompt < 0 ? session.messages : session.messages.slice(lastPrompt + 1);
  return after.some((m) => m.kind === "result") ? "idle" : "working";
}

/** A recorded prompt without the instructions the reply and artifact toggles appended. */
export function splitPrompt(prompt: string): { text: string; askedForResult: boolean; askedForArtifact: boolean } {
  let text = prompt;
  const askedForResult = text.endsWith(RESULT_SUFFIX);
  if (askedForResult) text = text.slice(0, -RESULT_SUFFIX.length);
  const askedForArtifact = text.endsWith(ARTIFACT_SUFFIX);
  if (askedForArtifact) text = text.slice(0, -ARTIFACT_SUFFIX.length);
  return { text, askedForResult, askedForArtifact };
}

function parseSessionTile(raw: unknown): PublishedSessionTile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const optionalString = (v: unknown) => v === null || isString(v);
  if (!isString(t.tileId) || !isString(t.workstreamId) || !isString(t.title) || typeof t.linked !== "boolean"
    || !optionalString(t.summary) || !optionalString(t.linkRevision)
    || !(t.lastActivity === null || isTime(t.lastActivity)) || (t.origin !== "phone" && t.origin !== "laptop")) return null;
  return {
    tileId: t.tileId, workstreamId: t.workstreamId, title: t.title, summary: t.summary as string | null,
    linked: t.linked, linkRevision: t.linkRevision as string | null, lastActivity: t.lastActivity as number | null, origin: t.origin,
  };
}

/** The laptop's session tiles, by shape only. Empty for an older laptop or another version. */
export function readSessionTiles(doc: CompanionDocument): PublishedSessionTile[] {
  if (!isKnownSchema(doc)) return [];
  const raw = doc.laptop?.tiles;
  if (!Array.isArray(raw)) return [];
  return raw.map(parseSessionTile).filter((t): t is PublishedSessionTile => t !== null);
}

export type MessageCheck = { ok: true } | { ok: false; error: string };

/** What the laptop checks before storing a message an agent sent. */
export function checkMessage(kind: string, text: string): MessageCheck {
  if (kind !== "progress" && kind !== "result") return { ok: false, error: 'The kind must be "progress" or "result".' };
  if (text.trim() === "") return { ok: false, error: "The message is empty." };
  if (text.length > MAX_MESSAGE_LENGTH) return { ok: false, error: `The message is longer than ${MAX_MESSAGE_LENGTH} characters.` };
  return { ok: true };
}

// ── Authenticity of what the laptop publishes ──────────────────────────

/** The exact bytes signed for a session's header. */
export function canonicalSession(session: Pick<PhoneSession, "id" | "workstreamId" | "workstreamName" | "requestId" | "title" | "createdAt">): string {
  return JSON.stringify([SIGNED_FORMAT, "session", session.id, session.workstreamId, session.workstreamName, session.requestId, session.title, session.createdAt]);
}

/** The exact bytes signed for one message, bound to its session. */
export function canonicalMessage(sessionId: string, message: Pick<SessionMessage, "id" | "kind" | "text" | "at">): string {
  return JSON.stringify([SIGNED_FORMAT, "message", sessionId, message.id, message.kind, message.text, message.at]);
}

type Unsigned<T> = Omit<T, "signature">;

/** Signs a session and its messages with the pairing secret (laptop side). */
export async function signSession(
  secret: string,
  session: Unsigned<Omit<PhoneSession, "messages">> & { messages: Unsigned<SessionMessage>[] },
): Promise<PhoneSession> {
  const key = await hmacKey(secret);
  const sign = async (text: string) => hex(await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  const messages = await Promise.all(session.messages.map(async (m) => ({ ...m, signature: await sign(canonicalMessage(session.id, m)) })));
  return { ...session, messages, signature: await sign(canonicalSession(session)) };
}

/**
 * Keeps only what the paired laptop signed: sessions whose header verifies,
 * and within them, messages that verify. A document writer without the secret
 * can neither invent a session nor slip a message into a real one.
 */
export async function verifySessions(sessions: PhoneSession[], secret: string): Promise<PhoneSession[]> {
  if (!secret) return [];
  const key = await hmacKey(secret);
  const expected = async (text: string) => hex(await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  const verified: PhoneSession[] = [];
  for (const session of sessions) {
    if (!constantTimeEqual(await expected(canonicalSession(session)), session.signature)) continue;
    const messages: SessionMessage[] = [];
    const seen = new Set<string>();
    for (const message of session.messages) {
      // A genuine message replayed (duplicated) by a document writer counts once.
      if (seen.has(message.id)) continue;
      if (constantTimeEqual(await expected(canonicalMessage(session.id, message)), message.signature)) {
        seen.add(message.id);
        messages.push(message);
      }
    }
    // The laptop never publishes more than the latest MAX_MESSAGES_PER_SESSION.
    messages.sort((a, b) => a.at - b.at);
    verified.push({ ...session, messages: messages.slice(-MAX_MESSAGES_PER_SESSION) });
  }
  return verified;
}

/** When a session last changed: its latest message, or its start. Signed, so trustworthy once verified. */
export function lastActivity(session: PhoneSession): number {
  return session.messages.reduce((latest, m) => Math.max(latest, m.at), session.createdAt);
}

/**
 * Drops sessions past retention. The laptop prunes them too, but a document
 * writer could put a genuine old session back; checking against the clock on
 * every read keeps the 3-day rule even then.
 */
export function freshSessions(sessions: PhoneSession[], now: number): PhoneSession[] {
  return sessions.filter((session) => now - lastActivity(session) <= SESSION_RETENTION_MS);
}
