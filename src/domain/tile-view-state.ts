import { parseTabs, type OpenTabs } from "./open-tabs";
/**
 * Tile view-state — pure helpers for serializing/deserializing the
 * per-tile "where the user was" state (active tab, opened file, etc.)
 * into the existing `tiles.config_json` blob under a `viewState`
 * sub-object.
 *
 * Each tile type has its own shape; everything is optional so older
 * config_json values (which don't have viewState) round-trip cleanly.
 *
 * Source of truth: this module. Consumers (RepoExplorerTile,
 * SessionMetaTile, WorkbenchTile, PlanTile) should only import the
 * types + helpers from here, not handle the JSON shape themselves.
 */

export interface RepoExplorerViewState {
  activeTab?: string; // "files" | "diff" | "log" | "hooks" | "search"
  currentDir?: string;
  filePath?: string;
  diffMode?: string; // "unstaged" | "last_commit" | "vs_master" | ...
  customDiffBranch?: string;
  diffLayout?: "split" | "unified";
  hookName?: string;
  /** Log tab: the commit whose diff is shown (the Plan graph's diff link, ADR 050). */
  commitHash?: string;
  /** Last content-search query, restored when reopening on the Search tab. */
  searchQuery?: string;
  /** Comments tab: thread selected when the tile was last persisted. */
  selectedCommentId?: string;
  /** Comments tab filters. Single-valued today; the panel accepts arrays. */
  commentStatus?: string;
  commentAuthor?: string;
  commentText?: string;
  mdViewMode?: "preview" | "edit" | "present";
  /** Current slide when mdViewMode === "present". */
  slideIndex?: number;
  /** Open file tabs, their order, preview, active file and places. */
  openTabs?: OpenTabs;
}

export interface SessionMetaViewState {
  activeTab?: string; // "config" | "files" | "checkpoints" | "events" | "database"
  filePath?: string;
  dbTable?: string;
  mdViewMode?: "preview" | "edit" | "present";
  slideIndex?: number;
}

export interface WorkbenchViewState {
  viewingPath?: string;
  mdViewMode?: "preview" | "edit" | "present";
  slideIndex?: number;
}

export interface PlanViewState {
  activeTab?: string;
}

export type AnyViewState =
  | { kind: "repo_explorer"; state: RepoExplorerViewState }
  | { kind: "session_meta"; state: SessionMetaViewState }
  | { kind: "workbench"; state: WorkbenchViewState }
  | { kind: "plan"; state: PlanViewState };

/**
 * Parse a raw `tiles.config_json` blob and return the embedded viewState
 * for the given tile kind, or an empty object if missing / malformed.
 * Never throws; bad JSON yields {}.
 */
export function parseViewState<K extends AnyViewState["kind"]>(
  configJson: string | null | undefined,
  kind: K,
): Extract<AnyViewState, { kind: K }>["state"] {
  if (!configJson) return {} as Extract<AnyViewState, { kind: K }>["state"];
  let parsed: unknown;
  try {
    parsed = JSON.parse(configJson);
  } catch {
    return {} as Extract<AnyViewState, { kind: K }>["state"];
  }
  if (!isJsonObject(parsed)) return {} as Extract<AnyViewState, { kind: K }>["state"];
  const vs = parsed.viewState;
  if (!isJsonObject(vs)) return {} as Extract<AnyViewState, { kind: K }>["state"];
  return sanitize(vs, kind);
}

/**
 * Merge a viewState update into an existing config_json blob and return
 * the new JSON string. Preserves all other top-level config fields. Drops
 * undefined viewState values so the persisted JSON stays small.
 */
export function mergeViewState<K extends AnyViewState["kind"]>(
  configJson: string | null | undefined,
  _kind: K,
  next: Extract<AnyViewState, { kind: K }>["state"],
): string {
  const base = (() => {
    if (!configJson) return {};
    try {
      const p = JSON.parse(configJson);
      return isJsonObject(p) ? p : {};
    } catch {
      return {};
    }
  })();
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    cleaned[k] = v;
  }
  return JSON.stringify({ ...base, viewState: cleaned });
}

function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sanitize<K extends AnyViewState["kind"]>(
  raw: Record<string, unknown>,
  kind: K,
): Extract<AnyViewState, { kind: K }>["state"] {
  const out: Record<string, unknown> = {};
  const str = (k: string) => {
    const v = raw[k];
    if (typeof v === "string" && v.length > 0) out[k] = v;
  };
  // Shared markdown present-mode fields, used by every tile that hosts the
  // markdown viewer (repo_explorer, session_meta, workbench).
  const mdPresentFields = () => {
    if (raw.mdViewMode === "preview" || raw.mdViewMode === "edit" || raw.mdViewMode === "present") {
      out.mdViewMode = raw.mdViewMode;
    }
    if (typeof raw.slideIndex === "number" && Number.isInteger(raw.slideIndex) && raw.slideIndex >= 0) {
      out.slideIndex = raw.slideIndex;
    }
  };
  switch (kind) {
    case "repo_explorer":
      str("activeTab");
      str("currentDir");
      str("filePath");
      str("diffMode");
      str("customDiffBranch");
      str("hookName");
      str("commitHash");
      str("searchQuery");
      str("selectedCommentId");
      str("commentStatus");
      str("commentAuthor");
      str("commentText");
      if (raw.diffLayout === "split" || raw.diffLayout === "unified") {
        out.diffLayout = raw.diffLayout;
      }
      mdPresentFields();
      if (isJsonObject(raw.openTabs) && Array.isArray(raw.openTabs.tabs)) out.openTabs = parseTabs(raw.openTabs);
      break;
    case "session_meta":
      str("activeTab");
      str("filePath");
      str("dbTable");
      mdPresentFields();
      break;
    case "workbench":
      str("viewingPath");
      mdPresentFields();
      break;
    case "plan":
      // Note: selectedHistoryPlanId + historySubTab were dropped in the
      // Plan tile redesign (plan-tile-redesign-f3457c). Old persisted
      // configs are silently ignored — only activeTab survives.
      str("activeTab");
      break;
  }
  return out as Extract<AnyViewState, { kind: K }>["state"];
}
