// @test-skip: pre-existing tile shell, individual subcomponents tested separately
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { FileIcon } from "../ui/components/FileIcon";
import Editor, { DiffEditor } from "@monaco-editor/react";
import type * as MonacoNs from "monaco-editor";
import { MarkdownView } from "../ui/MarkdownView";
import { FileEditorView, type MarkdownViewState } from "../files/FileEditorView";
import { MarkdownModeSelector } from "../ui/components/MarkdownModeSelector";
import type { BufferSnapshot } from "../files/FileBufferRegistry";
import AudioPlayer from "./AudioPlayer";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useBackend } from "../backend/context";
import { detectLanguage } from "../domain/tile-config";
import { joinPath, defaultRootDir, parentDir } from "../domain/platform";
import { subscribeWalkthroughNavigate } from "../domain/walkthrough-nav";
import { diffFileCommentable, diffModeEditable } from "../domain/diff-edit";
import { fileBufferRegistry } from "../files/FileBufferRegistry";
import { FileCommentsLayer } from "../files/FileCommentsLayer";
import { INTERACTIVE_ZONES_CLASS } from "../ui/interactive-zones";
import { isAudioFile, isImageFile, isSvgFile, isPdfFile, makeAudioBlobUrl, makeImageBlobUrl, makePdfBlobUrl, dirnameOf, toRepoRelative, type LinkTargetKind } from "../domain/file-types";
import { createNavigationStack, currentPath as navCurrent, canGoBack as navCanBack, canGoForward as navCanFwd, pushPath as navPush, goBack as navBack, goForward as navFwd, type NavigationStack } from "../domain/nav-history";
import {
  FolderIcon,
  DocumentIcon,
  DocumentTextIcon,
  ChevronUpIcon,
  ArrowPathIcon,
  FolderOpenIcon,
  CodeBracketSquareIcon,
  ClockIcon,
  BoltIcon,
  MusicalNoteIcon,
  ChatBubbleLeftRightIcon,
  EyeIcon,
  EyeSlashIcon,
  TableCellsIcon,
  MagnifyingGlassIcon,
  FunnelIcon,
  ExclamationTriangleIcon,
  PencilSquareIcon,
} from "@heroicons/react/24/outline";
import { SqliteTableView, fileSqliteOps } from "../ui/components/SqliteTableView";
import { ExcalidrawFileView } from "../diagram/ExcalidrawFileView";
import { FileContextMenu } from "../ui/components/FileContextMenu";
import { ZoomableImage } from "../ui/components/ZoomableImage";
import { PdfViewer } from "../ui/components/PdfViewer";
import { GITHUB_DARK_DIFF_THEME, defineGithubDiffTheme } from "../ui/monaco-diff-theme";
import { openPath } from "@tauri-apps/plugin-opener";
import { useFileComments } from "../files/useFileComments";
import { hideResolvedComments } from "../files/comments-layer";
import {
  READING_ORDER_PROMPT,
  defaultDiffSort,
  driftDescription,
  sortDiffFiles,
  type DiffOrderView,
  type DiffSort,
} from "../domain/diff-reading-order";
import {
  changedCommentLines,
  diffFileLabel,
  hiddenRangesShowing,
  type LineRange,
} from "../domain/diff-comment-filter";
import { useAllFileComments } from "../files/useAllFileComments";
import { CommentsPanel } from "../files/CommentsPanel";
import type { CommentFilters } from "../domain/comment-navigation";
import { RepoContentSearch } from "./RepoContentSearch";
import { debounce } from "../domain/debounce";
import { getAppSettings, subscribeAppSettings } from "../domain/app-settings";
import { parseViewState } from "../domain/tile-view-state";
import {
  activate as activateTab, closeAll as closeAllTabs, closeOthers as closeOtherTabs, closeRight as closeRightTabs,
  closeTab as closeOneTab, emptyTabs, jumpTo as jumpToTab, keep as keepTab, openTab, setPlace, switcherOrder,
  togglePin as togglePinTab, type OpenIntent, type OpenTabs, type Place,
} from "../domain/open-tabs";
import { OpenTabsBar, TabSwitcher } from "./OpenTabsBar";
import { useTileViewStatePersist } from "../domain/useTileViewStatePersist";
import { useDiffPanelWidth } from "./useDiffPanelWidth";

interface Props {
  tileId: string;
  isFocused: boolean;
  rootDir?: string;
  initialPath?: string;
  workstreamId?: string;
  workstreamVisible?: boolean;
  configJson?: string;
  onConfigChange?: (configJson: string) => void;
}

interface DirEntry {
  name: string;
  isDir: boolean;
  fullPath: string;
  modifiedEpoch: number;
  size: number;
}

type Mode = "browse" | "view" | "audio" | "image" | "pdf" | "log" | "hooks" | "sqlite" | "search" | "comments" | "diagram";
/**
 * `exact_base`: a feature run's Changes (ADR 049), its base commit vs HEAD
 * exactly, with no merge base; set from a view state, not picked in the toolbar.
 */
type DiffMode = "unstaged" | "last_commit" | "branch_vs_master" | "custom_branch" | "exact_base";

/** The modes that compare against a chosen ref (`customDiffBranch`). */
const takesBaseRef = (mode: DiffMode | null | undefined) => mode === "custom_branch" || mode === "exact_base";

const MARKDOWN_EXTS = new Set(["md", "mdx", "markdown"]);
const SQLITE_EXTS = new Set(["db", "sqlite", "sqlite3", "db3"]);
const FILE_EDITOR_EXCLUDED_EXTS = new Set([
  "excalidraw",
  "wav", "mp3", "ogg", "flac",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico",
  "mp4", "mov", "webm",
  "pdf", "zip", "gz", "tar", "7z", "exe", "dll", "so", "dylib",
  "db", "sqlite", "sqlite3", "db3",
]);
const AUDIO_SIZE_LIMIT_BYTES = 100 * 1024 * 1024; // 100 MB

function extensionFor(path: string): string {
  return path.split(/[\\/.]/).pop()?.toLowerCase() || "";
}

/**
 * Canonicalise a path for prefix/equality comparison only — never for I/O.
 *
 * `fs-change` payloads come from the OS watcher and may use a different
 * separator than the path we constructed, so both sides are folded onto `/`
 * before comparing. Folding onto `\` instead would be wrong on Unix, where a
 * backslash is a legal filename character.
 */
function normalizeForCompare(path: string): string {
  return path.replace(/[\\/]+/g, "/");
}

function isMarkdown(path: string): boolean {
  return MARKDOWN_EXTS.has(extensionFor(path));
}

function isSqliteByExt(path: string): boolean {
  return SQLITE_EXTS.has(extensionFor(path));
}

export function shouldUseFileEditor(path: string): boolean {
  return !FILE_EDITOR_EXCLUDED_EXTS.has(extensionFor(path));
}

/** Files whose view is a loaded object URL (cleared at the start of every open). */
function isMediaPath(path: string): boolean {
  return (isImageFile(path) && !isSvgFile(path)) || isAudioFile(path) || isPdfFile(path);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/**
 * Parse a unified diff to extract old (original) and new (modified) content.
 */
export function parseDiffToSides(diffText: string): { original: string; modified: string } {
  if (!diffText.trim()) return { original: "", modified: "" };

  const lines = diffText.split("\n");
  const originalLines: string[] = [];
  const modifiedLines: string[] = [];
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;

    if (line.startsWith("-")) {
      originalLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      modifiedLines.push(line.slice(1));
    } else if (line.startsWith(" ") || line === "") {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      originalLines.push(content);
      modifiedLines.push(content);
    }
  }

  return { original: originalLines.join("\n"), modified: modifiedLines.join("\n") };
}

export default function RepoExplorerTile({ tileId, isFocused, rootDir, initialPath, workstreamId, workstreamVisible = true, configJson, onConfigChange }: Props) {
  const backend = useBackend();

  const [mode, setMode] = useState<Mode>(initialPath ? "view" : "browse");
  // Browse state
  const [currentDir, setCurrentDir] = useState(rootDir || defaultRootDir());
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [dirError, setDirError] = useState<string | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [searchFilter, setSearchFilter] = useState("");
  // Last content-search ("search all files") query, persisted in view-state.
  const [contentSearchQuery, setContentSearchQuery] = useState("");
  // View state
  const [filePath, setFilePath] = useState(initialPath || "");
  const [content, setContent] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  // Audio state — populated when openFile detects an audio extension.
  // We keep both the object URL (for `<audio src>`) and the raw bytes
  // (so the waveform component can decode them).
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioBytes, setAudioBytes] = useState<ArrayBuffer | null>(null);
  const [audioSizeBytes, setAudioSizeBytes] = useState(0);
  const [audioTooLarge, setAudioTooLarge] = useState(false);
  // Image preview state.
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  // PDF preview state.
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [pdfSizeBytes, setPdfSizeBytes] = useState(0);
  // File-viewer navigation history: each entry is an absolute file path.
  // Empty when not in a file/image/audio view (i.e. we're browsing).
  const [navStack, setNavStack] = useState<NavigationStack | null>(null);
  // Open files as tabs (preview + kept), per tile; persisted in view state.
  const [openTabs, setOpenTabs] = useState<OpenTabs>(emptyTabs);
  // Each open file's Monaco view state and markdown mode, so a tab comes back
  // exactly as it was left (its buffer, with undo history, stays acquired).
  const [editorStates, setEditorStates] = useState<Record<string, unknown>>({});
  const [mdModes, setMdModes] = useState<Record<string, "preview" | "edit" | "present">>({});
  // A file shown by "Reveal in tree", highlighted in the listing.
  const [revealedPath, setRevealedPath] = useState<string | null>(null);
  // Ctrl+Tab switcher: candidates (most recent first) and the highlighted one.
  const [switcher, setSwitcher] = useState<{ paths: string[]; index: number } | null>(null);
  const [imageSizeBytes, setImageSizeBytes] = useState(0);
  // Ctrl+P search overlay
  const [showFileSearch, setShowFileSearch] = useState(false);
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [fileSearchResults, setFileSearchResults] = useState<string[]>([]);
  const [fileSearchLoading, setFileSearchLoading] = useState(false);
  const fileSearchInputRef = useRef<HTMLInputElement>(null);
  // Diff mode state
  const [activeDiffMode, setActiveDiffMode] = useState<DiffMode | null>(null);
  const [diffFiles, setDiffFiles] = useState<Array<{ path: string; status: "A" | "M" | "D" | "R" }>>([]);
  const [diffBefore, setDiffBefore] = useState<string>("");
  const [diffAfter, setDiffAfter] = useState<string>("");
  const [diffFilePath, setDiffFilePathState] = useState<string>("");
  // Mirrors the selection synchronously, so an async refresh that lands before
  // React re-renders still sees what is (or is no longer) selected.
  const diffFilePathRef = useRef("");
  const setDiffFilePath = useCallback((path: string) => {
    diffFilePathRef.current = path;
    setDiffFilePathState(path);
  }, []);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffBranches, setDiffBranches] = useState<string[]>([]);
  const [customDiffBranch, setCustomDiffBranch] = useState("");
  // Diff layout: "unified" (default, single pane) | "split" (classic
  // side-by-side). Persisted in tile view-state.
  const [diffLayout, setDiffLayout] = useState<"split" | "unified">("unified");
  // In-place diff editing: only the unstaged diff has the working file on its
  // modified side, so only it can be written back (see domain/diff-edit.ts).
  const [diffDirty, setDiffDirty] = useState(false);
  const [diffSaving, setDiffSaving] = useState(false);
  const diffEditorRef = useRef<MonacoNs.editor.ICodeEditor | null>(null);
  const diffRequestEpochRef = useRef(0);
  const [diffCommentEditor, setDiffCommentEditor] =
    useState<MonacoNs.editor.ICodeEditor | null>(null);
  const [diffEditorReadyToken, setDiffEditorReadyToken] = useState(0);
  // "Code comments": narrow the file list to files whose changes touch a code
  // comment, and collapse each diff to just those comment lines.
  const [diffCommentsOnly, setDiffCommentsOnly] = useState(false);
  // Changed comment lines per file; null while the changed files are scanned.
  const [codeCommentCounts, setCodeCommentCounts] = useState<Map<string, number> | null>(null);
  // Agent-recommended reading order for the current diff (ADR 032), and the
  // chosen sort. The sort is deliberately not persisted: every load applies
  // the default, so a remembered "Name" can never hide a new order.
  const [diffOrder, setDiffOrder] = useState<DiffOrderView | null>(null);
  const [diffSort, setDiffSort] = useState<DiffSort>("name");
  const diffPanel = useDiffPanelWidth();
  // Generation of the latest file-list + order read. Separate from
  // diffRequestEpochRef (which file selection also bumps) so picking a file
  // never cancels an order refresh, while an older read can never overwrite a
  // newer one.
  const diffListingGenRef = useRef(0);
  // A save event never runs alongside a diff activation: one arriving
  // mid-activation is deferred until it finishes. Racing them let the event
  // cancel the activation's side load (blank editor) or an older activation's
  // error wipe the newer list.
  const activationInFlightRef = useRef<number | null>(null);
  const activationIdRef = useRef(0);
  const pendingListingRefreshRef = useRef(false);
  const runListingRefreshRef = useRef<(() => void) | null>(null);
  const [diffOriginalEditor, setDiffOriginalEditor] =
    useState<MonacoNs.editor.ICodeEditor | null>(null);
  const diffAfterRef = useRef("");
  const diffEditableRef = useRef(false);
  // Git branch state
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  // Git log state
  const [logCommits, setLogCommits] = useState<Array<{ hash: string; short_hash: string; message: string; author: string; date: string }>>([]);
  const [logLoading, setLogLoading] = useState(false);
  const [logTracking, setLogTracking] = useState<{ ahead: number; behind: number; remoteHeadShort: string } | null>(null);
  const [commitDiffHash, setCommitDiffHash] = useState<string>("");
  // Git hooks state. Hooks are edited through FileEditorView (same Ctrl+S /
  // autosave UX as any regular file), so we only track which hook is selected.
  const [hooksList, setHooksList] = useState<Array<{ name: string; path: string; content_preview: string }>>([]);
  const [hooksLoading, setHooksLoading] = useState(false);
  const [hookSelection, setHookSelection] = useState<{ name: string; path: string } | null>(null);
  const [editorSnapshot, setEditorSnapshot] = useState<BufferSnapshot | null>(null);
  // Markdown view/edit toggle from FileEditorView. Null when the current
  // file isn't markdown or no toggle is meaningful (conflict, save_blocked).
  const [editorViewState, setEditorViewState] = useState<MarkdownViewState | null>(null);
  // Inline file-comments toggle. Persisted per-workstream via settings.
  // Comments live in the bound Copilot session's session.db (unify-commenting),
  // so a linked session is required to enable them.
  const [commentsEnabled, setCommentsEnabled] = useState(false);
  // Hide closed threads so a heavily-reviewed file shows only what still needs
  // attention. Separate from `commentsEnabled`: turning comments off hides
  // everything, this narrows what is shown.
  const [hideResolved, setHideResolved] = useState(false);
  const [hasSession, setHasSession] = useState(false);
  useEffect(() => {
    if (!workstreamId) {
      setHasSession(false);
      return;
    }
    let cancelled = false;
    void backend
      .resolveWorkstreamSession(workstreamId)
      .then((s) => { if (!cancelled) setHasSession(!!s); })
      .catch(() => { if (!cancelled) setHasSession(false); });
    return () => { cancelled = true; };
  }, [workstreamId, backend, filePath]);
  useEffect(() => {
    if (!workstreamId) return;
    let cancelled = false;
    void invoke<string | null>("get_setting", { key: `comments-visible:${workstreamId}` })
      .then((v) => { if (!cancelled) setCommentsEnabled(v === "1"); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [workstreamId]);
  // ─── Comments tab (cross-file comment navigation) ───
  // Workstream-wide comment list; read-only. Every mutation still happens in
  // the editor's view zone, so there is a single code path for status changes.
  const allComments = useAllFileComments(workstreamId ?? null);
  // Path opened FROM the Comments tab. Keeps the tab active while its editor
  // shows a file, so switching tabs doesn't strand the user in "files".
  const [commentsNavPath, setCommentsNavPath] = useState<string | null>(null);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  // Current text of the file open in the Comments tab, for drift badging.
  const [commentsFileLines, setCommentsFileLines] = useState<string[] | null>(null);
  /**
   * MUST be referentially stable: `FileEditorView`'s acquire effect lists
   * `onSnapshotChange` in its deps, so an inline arrow here re-runs that effect
   * on every render — release + re-acquire forever, which showed up as
   * flickering drift badges and a file that never finished loading.
   */
  const handleCommentsSnapshot = useCallback((snap: BufferSnapshot | null) => {
    setEditorSnapshot(snap);
    const text = snap ? fileBufferRegistry.getModel(snap.path)?.getValue() : undefined;
    setCommentsFileLines(text === undefined ? null : text.split(/\r?\n/));
  }, []);
  const [commentFilters, setCommentFilters] = useState<CommentFilters>({
    statuses: [],
    authors: [],
    text: "",
  });

  // In the Comments tab the open file comes from commentsNavPath (openFile is
  // bypassed there), so the per-file hook has to key on that instead.
  const activeCommentFilePath = mode === "comments" ? commentsNavPath : (filePath || null);
  const fileComments = useFileComments(workstreamId ?? null, rootDir ?? null, activeCommentFilePath);
  // No polling: reload from session.db when comments are turned on or the file
  // (re)opens. The hook reloads on file change; this covers the toggle-on case.
  useEffect(() => {
    if (commentsEnabled) void fileComments.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentsEnabled]);
  const visibleFileComments = useMemo(
    () => hideResolvedComments(fileComments.comments, hideResolved),
    [fileComments.comments, hideResolved],
  );
  const resolvedHiddenCount = fileComments.comments.length - visibleFileComments.length;

  const commentsAvailable = Boolean(workstreamId && hasSession);
  const toggleCommentsVisible = useCallback(() => {
    if (!commentsAvailable) return;
    setCommentsEnabled((v) => {
      const next = !v;
      if (workstreamId) {
        void invoke("set_setting", { key: `comments-visible:${workstreamId}`, value: next ? "1" : "0" }).catch(() => {});
      }
      return next;
    });
  }, [workstreamId, commentsAvailable]);
  // Right-click context menu state. Anchored to viewport coordinates of
  // the contextmenu event; null when closed.
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; path: string; isDir: boolean } | null>(null);

  // Font size (Ctrl+= / Ctrl+- and A-/A+ toolbar buttons)
  // Read global font sizes from app settings. RepoExplorer no longer has a
  // per-tile font size; the Settings modal globals drive Monaco editors
  // (text) and MarkdownView (markdown). We keep two local snapshots so
  // re-render fires when the global changes.
  const [globalTextFont, setGlobalTextFont] = useState<number>(() => getAppSettings().textFontSize);
  const [globalMarkdownFont, setGlobalMarkdownFont] = useState<number>(() => getAppSettings().markdownFontSize);
  useEffect(
    () =>
      subscribeAppSettings((s) => {
        setGlobalTextFont(s.textFontSize);
        setGlobalMarkdownFont(s.markdownFontSize);
      }),
    [],
  );

  // Ctrl+P keyboard navigation
  const [fileSearchSelectedIndex, setFileSearchSelectedIndex] = useState(0);

  // Monaco editor ref (to trigger find widget programmatically)
  const editorRef = useRef<unknown>(null);
  // Line to reveal once the next opened file's editor mounts (set when a
  // content-search result is opened; matched by path so it only applies to
  // that file).
  const pendingRevealLineRef = useRef<{ path: string; line: number } | null>(null);

  const [walkthroughLine, setWalkthroughLine] = useState<number | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);

  const loadDir = useCallback(async (dir: string) => {
    setDirLoading(true);
    setDirError(null);
    try {
      const raw = await backend.listDirectory(dir);
      setEntries(raw.map((e) => ({
        name: e.name,
        isDir: e.is_dir,
        fullPath: joinPath(dir, e.name),
        modifiedEpoch: e.modified_epoch,
        size: e.size,
      })));
      setCurrentDir(dir);
    } catch (e) {
      setDirError(String(e));
    } finally {
      setDirLoading(false);
    }
  }, [backend]);

  // Create a new file or folder inside `dir`, then refresh the listing.
  // Name entry lives in FileContextMenu instead of window.prompt, which is not
  // implemented consistently by WKWebView.
  const createEntry = useCallback(async (
    dir: string,
    kind: "file" | "folder",
    name: string,
  ) => {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("A name is required.");
    const target = joinPath(dir, trimmed);
    try {
      if (kind === "file") {
        await backend.createFile(target);
      } else {
        await backend.createDirectory(target);
      }
      await loadDir(dir);
    } catch (e) {
      setDirError(String(e));
      throw e;
    }
  }, [backend, loadDir]);


  // Blob with the right MIME, and creates an object URL. The shared
  // makeAudioBlobUrl helper is also used by Meta and Workbench tiles.
  const loadAudioFile = useCallback(async (audioPath: string): Promise<{ url: string; bytes: ArrayBuffer; size: number }> => {
    const b64 = await invoke<string>("read_file_base64", { path: audioPath });
    const r = makeAudioBlobUrl(audioPath, b64);
    return { url: r.url, bytes: r.bytes, size: r.size };
  }, []);

  // Revoke any previously-created audio object URL when it changes or the
  // tile unmounts. Without this we leak megabytes per file open.
  useEffect(() => {
    const prev = audioUrl;
    return () => { if (prev) URL.revokeObjectURL(prev); };
  }, [audioUrl]);

  useEffect(() => {
    const prev = imageUrl;
    return () => { if (prev) URL.revokeObjectURL(prev); };
  }, [imageUrl]);

  useEffect(() => {
    const prev = pdfUrl;
    return () => { if (prev) URL.revokeObjectURL(prev); };
  }, [pdfUrl]);

  const openSeqRef = useRef(0);
  const pendingOpenRef = useRef<{ seq: number; path: string } | null>(null);
  const [focusEditorPath, setFocusEditorPath] = useState<string | null>(null);
  const openFile = useCallback(async (
    path: string,
    navMode: "push" | "replace" | "none" = "push",
    // Casual opens (tree, links, Ctrl+P, search, walkthroughs) reuse the preview tab.
    // "activate" selects an existing tab without adding, replacing or closing any.
    intent: OpenIntent | "activate" | "none" = "preview",
  ) => {
    const trimmedPath = path.trim();
    if (!trimmedPath) return;
    // Only the latest open may publish what is shown; slower earlier reads are dropped.
    const seq = ++openSeqRef.current;
    const stale = () => seq !== openSeqRef.current;
    pendingOpenRef.current = { seq, path: trimmedPath };
    // A one-shot line reveal (search, walkthrough) belongs to its file; leaving the file spends it.
    if (pendingRevealLineRef.current && pendingRevealLineRef.current.path !== trimmedPath) {
      pendingRevealLineRef.current = null;
      setWalkthroughLine(null);
    }
    if (intent === "activate") setOpenTabs((t) => (t.tabs.some((x) => x.path === trimmedPath) ? activateTab(t, trimmedPath) : t));
    else if (intent !== "none") setOpenTabs((t) => openTab(t, trimmedPath, intent));
    if (navMode === "push") {
      setNavStack((prev) => (prev ? navPush(prev, trimmedPath) : createNavigationStack(trimmedPath)));
    }
    setFileError(null);
    setFileLoading(true);
    setAudioUrl(null);
    setAudioBytes(null);
    setAudioTooLarge(false);
    setImageUrl(null);
    setPdfUrl(null);
    setEditorSnapshot(null);
    setCommitDiffHash("");

    // Image branch — fast path: read base64, render <img>.
    // SVGs are excluded here so they flow to the file editor (view/edit toggle).
    if (isImageFile(trimmedPath) && !isSvgFile(trimmedPath)) {
      try {
        const b64 = await invoke<string>("read_file_base64", { path: trimmedPath });
        if (stale()) return;
        const r = makeImageBlobUrl(trimmedPath, b64);
        setImageUrl(r.url);
        setImageSizeBytes(r.size);
        setFilePath(trimmedPath);
        setContent(null);
        setMode("image");
        return;
      } catch (e) {
        if (!stale()) setFileError(String(e));
        return;
      } finally {
        if (!stale()) setFileLoading(false);
      }
    }

    // Audio branch.
    if (isAudioFile(trimmedPath)) {
      try {
        // Peek at the size via the directory listing if we have it.
        const found = entries.find((e) => e.fullPath === trimmedPath);
        if (found && found.size > AUDIO_SIZE_LIMIT_BYTES) {
          setAudioUrl(null);
          setAudioBytes(null);
          setAudioSizeBytes(found.size);
          setAudioTooLarge(true);
          setFilePath(trimmedPath);
          setMode("audio");
          setFileLoading(false);
          return;
        }
        const { url, bytes, size } = await loadAudioFile(trimmedPath);
        if (stale()) { URL.revokeObjectURL(url); return; }
        // Defensive: if size came back larger than the limit anyway, abort.
        if (size > AUDIO_SIZE_LIMIT_BYTES) {
          URL.revokeObjectURL(url);
          setAudioUrl(null);
          setAudioBytes(null);
          setAudioSizeBytes(size);
          setAudioTooLarge(true);
        } else {
          setAudioUrl(url);
          setAudioBytes(bytes);
          setAudioSizeBytes(size);
        }
        setFilePath(trimmedPath);
        setContent(null);
        setMode("audio");
        return;
      } catch (e) {
        if (!stale()) setFileError(String(e));
        return;
      } finally {
        if (!stale()) setFileLoading(false);
      }
    }

    // PDF branch — read base64, render in an embedded viewer.
    if (isPdfFile(trimmedPath)) {
      try {
        const found = entries.find((e) => e.fullPath === trimmedPath);
        const b64 = await invoke<string>("read_file_base64", { path: trimmedPath });
        if (stale()) return;
        const r = makePdfBlobUrl(trimmedPath, b64);
        setPdfUrl(r.url);
        setPdfSizeBytes(found?.size ?? r.size);
        setFilePath(trimmedPath);
        setContent(null);
        setMode("pdf");
        return;
      } catch (e) {
        if (!stale()) setFileError(String(e));
        return;
      } finally {
        if (!stale()) setFileLoading(false);
      }
    }

    // SQLite branch — try by extension first, then sniff the magic header
    // to catch non-standard names (e.g. Copilot's session.db).
    // Excalidraw drawings open as a canvas (ADR 043), which reads the file itself.
    if (extensionFor(trimmedPath) === "excalidraw") {
      setFilePath(trimmedPath);
      setContent(null);
      setMode("diagram");
      setFileLoading(false);
      return;
    }

    const isSqlite = isSqliteByExt(trimmedPath) || await invoke<boolean>("is_sqlite_file", { path: trimmedPath }).catch(() => false);
    if (stale()) return;
    if (isSqlite) {
      setFilePath(trimmedPath);
      setContent(null);
      setMode("sqlite");
      setFileLoading(false);
      return;
    }

    setFilePath(trimmedPath);
    setContent(null);
    setMode("view");
    setFileLoading(false);
    // Don't clear activeDiffMode here — it persists from browse diff selection.
  }, [entries, loadAudioFile]);

  // Follow a code walkthrough. The controller tile owns the trace and step
  // order; this tile just reveals whatever line it is told to. Events are
  // filtered by tile id so only the explicitly-bound explorer reacts — several
  // explorers can be open, and the others must stay where the user left them.
  useEffect(() => {
    return subscribeWalkthroughNavigate((payload) => {
      if (payload.explorerTileId !== tileId) return;
      pendingRevealLineRef.current = { path: payload.path, line: payload.line };
      setWalkthroughLine(payload.line);
      void openFile(payload.path);
    });
  }, [tileId, openFile]);


  // Load directory on mount (browse mode)
  useEffect(() => {
    if (!initialPath) {
      loadDir(currentDir);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-open if initialPath provided
  useEffect(() => {
    if (initialPath) openFile(initialPath);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Watch directory for filesystem changes (replaces 3s polling).
  // The fs-change events from Rust are already debounced to 500 ms and
  // filtered for node_modules/.git/target, but a single user action can
  // still produce many distinct event paths under the watched dir. We
  // debounce again on the React side so we issue at most one
  // listDirectory() round-trip per quiet window.
  useEffect(() => {
    invoke("watch_directory", { path: currentDir }).catch(() => {});
    const refreshEntries = debounce(async () => {
      if (mode === "browse" && !activeDiffMode) {
        try {
          const raw = await backend.listDirectory(currentDir);
          const fresh = raw.map((e) => ({
            name: e.name,
            isDir: e.is_dir,
            fullPath: joinPath(currentDir, e.name),
            modifiedEpoch: e.modified_epoch,
            size: e.size,
          }));
          setEntries(fresh);
        } catch { /* ignore */ }
      }
    }, 200);
    const refreshLegacyContent = debounce(async () => {
      if (mode === "view" && filePath && !shouldUseFileEditor(filePath)) {
        try {
          const newContent = await backend.readFile(filePath);
          setContent((prev) => prev === newContent ? prev : newContent);
        } catch { /* ignore */ }
      }
    }, 200);
    const unlisten = listen<{ path: string; kind: string }>("fs-change", (event) => {
      // Skip when our workstream isn't active — the user can't see refreshes
      // anyway and a fs-change burst would otherwise wake every Repo
      // Explorer subscriber across every loaded workstream.
      if (!workstreamVisible) return;
      const changedPath = normalizeForCompare(event.payload.path);
      const normalDir = normalizeForCompare(currentDir);
      if (!changedPath.startsWith(normalDir)) return;
      if (mode === "browse" && !activeDiffMode) {
        refreshEntries();
      } else if (mode === "view" && filePath && !shouldUseFileEditor(filePath)) {
        const normalFile = normalizeForCompare(filePath);
        if (changedPath === normalFile || changedPath.startsWith(normalDir)) {
          refreshLegacyContent();
        }
      }
    });
    return () => {
      refreshEntries.cancel();
      refreshLegacyContent.cancel();
      invoke("unwatch_directory", { path: currentDir }).catch(() => {});
      unlisten.then((u) => u());
    };
  }, [currentDir, mode, activeDiffMode, filePath, backend, workstreamVisible]);

  // Fetch current branch on mount and when directory changes
  useEffect(() => {
    const gitDir = rootDir || currentDir;
    backend.gitCurrentBranch(gitDir)
      .then((b) => setCurrentBranch(b || null))
      .catch(() => setCurrentBranch(null));
  }, [rootDir, currentDir, backend]);

  const handleBackToBrowse = useCallback(() => {
    openSeqRef.current += 1;
    setContent(null);
    setFilePath("");
    setFileError(null);
    setEditorSnapshot(null);
    setAudioUrl(null);
    setAudioBytes(null);
    setAudioTooLarge(false);
    setPdfUrl(null);
    setNavStack(null);
    setMode("browse");
  }, []);

  // ─── Open file tabs ───
  // The file a tab stands for while it is on screen (none while browsing).
  const shownPath =
    mode !== "browse" && !activeDiffMode && filePath && !filePath.startsWith("commit:") &&
    (mode === "view" || mode === "image" || mode === "audio" || mode === "pdf" || mode === "sqlite" || mode === "diagram")
      ? filePath
      : null;
  const latest = useRef({ openTabs, shownPath, switcher, activeDiffMode });
  useEffect(() => { latest.current = { openTabs, shownPath, switcher, activeDiffMode }; });

  const selectOpenTab = useCallback((path: string, opts: { focus?: boolean } = {}) => {
    setRevealedPath(null);
    setFocusEditorPath(opts.focus ? path : null);
    // Returning to a tab restores its own place, not an old reveal request.
    pendingRevealLineRef.current = null;
    setWalkthroughLine(null);
    // Tab keys work from Diff too: leave it, dropping any diff load in flight.
    if (latest.current.activeDiffMode) {
      diffRequestEpochRef.current += 1;
      setActiveDiffMode(null);
      setDiffBefore(""); setDiffAfter("");
      setDiffFiles([]);
      setDiffFilePath("");
    }
    void openFile(path, "push", "preview");
  }, [openFile, setDiffFilePath]);

  /** Applies a tab change; if the file on screen lost its tab, shows the next one (or the tree). */
  const changeTabs = useCallback((change: (t: OpenTabs) => OpenTabs) => {
    const { openTabs: before, shownPath: shown } = latest.current;
    const after = change(before);
    setOpenTabs(after);
    // Closing a tab whose file is still loading cancels that load.
    const pending = pendingOpenRef.current;
    if (
      pending && pending.seq === openSeqRef.current && pending.path !== shown &&
      before.tabs.some((t) => t.path === pending.path) && !after.tabs.some((t) => t.path === pending.path)
    ) {
      openSeqRef.current += 1;
      pendingOpenRef.current = null;
      setFileLoading(false);
      // Starting that open cleared the shown media; load it again.
      if (shown && after.tabs.some((t) => t.path === shown) && isMediaPath(shown)) void openFile(shown, "none", "activate");
    }
    if (!shown || after.tabs.some((t) => t.path === shown)) return;
    if (after.active) void openFile(after.active, "push", "none");
    else handleBackToBrowse();
  }, [openFile, handleBackToBrowse]);

  const revealInTree = useCallback((path: string) => {
    handleBackToBrowse();
    setSearchFilter("");
    setRevealedPath(path);
    void loadDir(dirnameOf(path));
  }, [handleBackToBrowse, loadDir]);

  // "Go to folder" opens the shown file's own folder, with the file highlighted.
  const goToFileFolder = useCallback(() => {
    if (filePath && !filePath.startsWith("commit:")) revealInTree(filePath);
    else handleBackToBrowse();
  }, [filePath, revealInTree, handleBackToBrowse]);

  // Editing a preview keeps it.
  useEffect(() => {
    if (editorSnapshot?.dirty && filePath) setOpenTabs((t) => keepTab(t, filePath));
  }, [editorSnapshot?.dirty, filePath]);

  // Text files stay loaded while their tab is open, so undo history survives
  // switching away. The editor itself releases its own hold on unmount.
  const heldBuffers = useRef(new Map<string, string>());
  useEffect(() => {
    const held = heldBuffers.current;
    const want = new Set(
      openTabs.tabs.map((t) => t.path).filter((p) => shouldUseFileEditor(p) && !isAudioFile(p) && (!isImageFile(p) || isSvgFile(p)) && !isPdfFile(p) && !isSqliteByExt(p)),
    );
    for (const [path, canonical] of held) {
      if (want.has(path)) continue;
      held.delete(path);
      if (canonical) fileBufferRegistry.release(canonical);
    }
    for (const path of want) {
      if (held.has(path)) continue;
      held.set(path, "");
      fileBufferRegistry.acquire(path).then(
        (snapshot) => {
          // Closed while loading: hand the hold straight back.
          if (held.get(path) === "") held.set(path, snapshot.path);
          else fileBufferRegistry.release(snapshot.path);
        },
        () => { if (held.get(path) === "") held.delete(path); },
      );
    }
  }, [openTabs.tabs]);
  useEffect(() => () => {
    for (const canonical of heldBuffers.current.values()) if (canonical) fileBufferRegistry.release(canonical);
    heldBuffers.current.clear();
  }, []);

  const handleEditorViewState = useCallback((state: MarkdownViewState | null) => {
    setEditorViewState(state);
    if (state && filePath) setMdModes((m) => (m[filePath] === state.mode ? m : { ...m, [filePath]: state.mode }));
  }, [filePath]);

  const rememberEditorState = useCallback((path: string, viewState: unknown, place: Place) => {
    setEditorStates((m) => ({ ...m, [path]: viewState }));
    setOpenTabs((t) => setPlace(t, path, place));
  }, []);

  // Ctrl+P handler
  useEffect(() => {
    // Hidden workstreams stay mounted with their focused tile; they must not steal keys.
    if (!isFocused || !workstreamVisible) return;
    const handler = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "p") {
        e.preventDefault();
        e.stopPropagation();
        setShowFileSearch(true);
        setFileSearchQuery("");
        setFileSearchResults([]);
      } else if (e.ctrlKey && e.key === "Tab") {
        // Ctrl+Tab / Ctrl+Shift+Tab: switch open files, most recent first.
        e.preventDefault();
        e.stopPropagation();
        const { openTabs: tabs, shownPath: shown, switcher: open } = latest.current;
        if (open) {
          const n = open.paths.length;
          setSwitcher({ ...open, index: (open.index + (e.shiftKey ? n - 1 : 1)) % n });
        } else {
          const paths = switcherOrder(tabs);
          if (paths.length === 0) return;
          const first = paths[0] === shown ? 1 : 0;
          setSwitcher({ paths, index: e.shiftKey ? paths.length - 1 : Math.min(first, paths.length - 1) });
        }
      } else if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === "w" || e.key === "W")) {
        const { shownPath: shown } = latest.current;
        if (!shown) return;
        e.preventDefault();
        e.stopPropagation();
        changeTabs((t) => closeOneTab(t, shown));
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        const { openTabs: tabs } = latest.current;
        if (tabs.tabs.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const next = jumpToTab(tabs, Number(e.key));
        if (next.active) selectOpenTab(next.active, { focus: true });
      } else if (e.ctrlKey && e.shiftKey && (e.key === "F" || e.key === "f")) {
        // Ctrl+Shift+F: open the content-search ("search all files") tab.
        e.preventDefault();
        e.stopPropagation();
        setActiveDiffMode(null);
        setContent(null);
        setFilePath("");
        setEditorSnapshot(null);
        setMode("search");
      }
    };
    // Releasing Ctrl opens the file highlighted in the switcher.
    const release = (e: KeyboardEvent) => {
      if (e.key !== "Control") return;
      const { switcher: open } = latest.current;
      if (!open) return;
      setSwitcher(null);
      selectOpenTab(open.paths[open.index], { focus: true });
    };
    // Capture: the editor must not swallow these first.
    window.addEventListener("keydown", handler, true);
    window.addEventListener("keyup", release, true);
    return () => {
      window.removeEventListener("keydown", handler, true);
      window.removeEventListener("keyup", release, true);
      // Losing focus or visibility mid-switch cancels the switcher.
      setSwitcher(null);
    };
  }, [isFocused, workstreamVisible, changeTabs, selectOpenTab]);

  // Focus search input when overlay opens
  useEffect(() => {
    if (showFileSearch) {
      setTimeout(() => fileSearchInputRef.current?.focus(), 50);
    }
  }, [showFileSearch]);

  // Debounced file search (Ctrl+P).
  // The cleanup function cancels the in-flight search via the Rust epoch
  // counter so the backend bails out promptly when the user keeps typing
  // (this is what prevented the IPC queue from blocking other tiles).
  useEffect(() => {
    if (!showFileSearch || !fileSearchQuery.trim()) {
      setFileSearchResults([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      // Cancel any previous in-flight search before starting a new one.
      try { await backend.cancelSearches(); } catch { /* ignore */ }
      if (cancelled) return;
      setFileSearchLoading(true);
      try {
        const results = await backend.searchFiles(currentDir, fileSearchQuery.trim());
        if (!cancelled) setFileSearchResults(results);
      } catch {
        if (!cancelled) setFileSearchResults([]);
      } finally {
        if (!cancelled) setFileSearchLoading(false);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      // Bump the epoch immediately so any running search bails on its next iter.
      void backend.cancelSearches();
    };
  }, [fileSearchQuery, showFileSearch, backend, currentDir]);

  const closeFileSearch = useCallback(() => {
    setShowFileSearch(false);
    setFileSearchQuery("");
    setFileSearchResults([]);
  }, []);

  const navigateUp = () => {
    const parent = parentDir(currentDir);
    if (parent && parent !== currentDir) loadDir(parent);
  };

  const handleEntryClick = (entry: DirEntry) => {
    setRevealedPath(null);
    if (entry.isDir) {
      loadDir(entry.fullPath);
      setSearchFilter("");
    } else {
      // Normal browse click clears diff mode
      setActiveDiffMode(null);
      setDiffBefore(""); setDiffAfter("");
      setDiffFilePath("");
      openFile(entry.fullPath);
    }
  };


  const handleLinkClick = useCallback(async (absPath: string, kind: LinkTargetKind) => {
    if (kind === "markdown" || kind === "image" || kind === "audio" || kind === "pdf" || kind === "file") {
      await openFile(absPath, "push");
      return;
    }
    // Fallback (shouldn't happen with current LinkTargetKind union).
    openPath(absPath).catch(() => {});
  }, [openFile]);

  const handleNavBack = useCallback(async () => {
    if (!navStack || !navCanBack(navStack)) return;
    const next = navBack(navStack);
    setNavStack(next);
    await openFile(navCurrent(next), "none", "activate");
  }, [navStack, openFile]);

  const handleNavForward = useCallback(async () => {
    if (!navStack || !navCanFwd(navStack)) return;
    const next = navFwd(navStack);
    setNavStack(next);
    await openFile(navCurrent(next), "none", "activate");
  }, [navStack, openFile]);

  const handleBrowseDialog = async () => {
    const file = await open({ title: "Open file", multiple: false, directory: false });
    if (file) openFile(file as string);
  };

  // Git root directory for diff commands (use rootDir, not browsed currentDir)
  const gitRoot = rootDir || currentDir;
  const diffSelectedStatus = diffFiles.find((file) => file.path === diffFilePath)?.status;
  const diffCommentPath =
    diffFileCommentable(activeDiffMode, diffSelectedStatus) && diffFilePath
      ? joinPath(gitRoot, diffFilePath)
      : null;
  const diffFileComments = useFileComments(
    workstreamId ?? null,
    gitRoot,
    diffCommentPath,
  );
  useEffect(() => {
    if (!activeDiffMode) return;
    let cancelled = false;
    void backend
      .gitListBranches(gitRoot)
      .then((branches) => {
        if (!cancelled) setDiffBranches(branches);
      })
      .catch((error) => {
        if (!cancelled) {
          setDiffBranches([]);
          setDiffError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeDiffMode, backend, gitRoot]);
  useEffect(() => {
    if (commentsEnabled) void diffFileComments.reload();
    // The hook reloads when the selected diff file changes; this handles the
    // persisted visibility setting becoming enabled after mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentsEnabled]);

  // Diff mode handlers
  const loadDiffSides = useCallback(async (
    file: string,
    mode: DiffMode,
    baseRef?: string | null,
    requestEpoch?: number,
  ) => {
    try {
      const { before, after } = await backend.gitDiffFileSides(
        gitRoot,
        file,
        mode,
        baseRef ?? null,
      );
      if (
        requestEpoch !== undefined &&
        requestEpoch !== diffRequestEpochRef.current
      ) {
        return;
      }
      setDiffBefore(before);
      setDiffAfter(after);
    } catch {
      if (
        requestEpoch !== undefined &&
        requestEpoch !== diffRequestEpochRef.current
      ) {
        return;
      }
      setDiffBefore("");
      setDiffAfter("");
    }
  }, [backend, gitRoot]);

  const diffEditable = diffModeEditable(activeDiffMode);
  // Hiding lines in one pane of a side-by-side diff would misalign the panes.
  const effectiveDiffLayout = diffCommentsOnly ? "unified" : diffLayout;
  const diffCommentable = diffFileCommentable(activeDiffMode, diffSelectedStatus);
  const diffCommentsEnabled =
    diffCommentable && commentsEnabled && commentsAvailable;
  // Same filter as the Files tab: the toggle is one setting across both, since
  // "only show me what is still open" is a property of how the user is working,
  // not of which tab they happen to be on.
  const visibleDiffComments = useMemo(
    () => hideResolvedComments(diffFileComments.comments, hideResolved),
    [diffFileComments.comments, hideResolved],
  );
  const currentCodeCommentLines = useMemo(
    () => (diffCommentsOnly && diffFilePath ? changedCommentLines(diffFilePath, diffBefore, diffAfter) : []),
    [diffCommentsOnly, diffFilePath, diffBefore, diffAfter],
  );
  // Sort first, filter second: positions number the whole order, so the
  // Code comments filter hides rows without renumbering the ones it keeps.
  const shownDiffRows = useMemo(() => {
    const rows = sortDiffFiles(diffFiles, diffOrder, diffSort);
    if (!diffCommentsOnly) return rows;
    if (!codeCommentCounts) return [];
    return rows.filter((row) => (codeCommentCounts.get(row.file.path) ?? 0) > 0);
  }, [diffCommentsOnly, diffFiles, codeCommentCounts, diffOrder, diffSort]);
  const shownDiffFiles = useMemo(() => shownDiffRows.map((row) => row.file), [shownDiffRows]);
  const codeCommentsEmpty = diffCommentsOnly && codeCommentCounts !== null && shownDiffFiles.length === 0;
  const toggleDiffCommentsOnly = useCallback(() => setDiffCommentsOnly((on) => !on), []);
  // Scan every changed file once per filter activation or diff refresh; the
  // file list cannot be narrowed without both sides of each file.
  useEffect(() => {
    if (!diffCommentsOnly || !activeDiffMode) {
      setCodeCommentCounts(null);
      return;
    }
    let cancelled = false;
    setCodeCommentCounts(null);
    const baseRef = takesBaseRef(activeDiffMode) ? customDiffBranch : null;
    const queue = diffFiles.filter((file) => file.status !== "D").map((file) => file.path);
    const counts = new Map<string, number>();
    const worker = async () => {
      for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
        try {
          const { before, after } = await backend.gitDiffFileSides(gitRoot, path, activeDiffMode, baseRef);
          counts.set(path, changedCommentLines(path, before, after).length);
        } catch {
          counts.set(path, 0);
        }
      }
    };
    void Promise.all(Array.from({ length: CODE_COMMENT_SCAN_CONCURRENCY }, worker)).then(() => {
      if (!cancelled) setCodeCommentCounts(counts);
    });
    return () => { cancelled = true; };
  }, [diffCommentsOnly, activeDiffMode, customDiffBranch, diffFiles, backend, gitRoot]);
  useEffect(() => { diffEditableRef.current = diffEditable; }, [diffEditable]);
  useEffect(() => { diffAfterRef.current = diffAfter; setDiffDirty(false); }, [diffAfter]);
  useEffect(() => {
    // setHiddenAreas exists on every Monaco code editor at runtime but is not in
    // the public typings. The diff editor's own "hide unchanged regions" uses
    // it with a different source, and Monaco unions the sources.
    const modified = diffCommentEditor as unknown as HiddenAreasEditor | null;
    const setModifiedHidden = modified?.setHiddenAreas?.bind(modified);
    if (!modified || !setModifiedHidden || !diffCommentsOnly) return;
    const modifiedLines = modified.getModel()?.getLineCount() ?? 0;
    setModifiedHidden(
      hiddenRangesShowing(modifiedLines, currentCodeCommentLines),
      DIFF_COMMENTS_ONLY_SOURCE,
    );
    // A unified diff still renders the original editor, as a column of old
    // line numbers. It cannot collapse in step without the diff's line
    // mapping, so it is hidden while filtering.
    diffOriginalEditor?.updateOptions?.({ lineNumbers: "off" });
    return () => {
      setModifiedHidden([], DIFF_COMMENTS_ONLY_SOURCE);
      diffOriginalEditor?.updateOptions?.({ lineNumbers: "on" });
    };
  }, [
    diffCommentEditor,
    diffOriginalEditor,
    diffEditorReadyToken,
    diffCommentsOnly,
    currentCodeCommentLines,
  ]);

  /**
   * Save an in-place diff edit.
   *
   * Routed through the shared FileBufferRegistry rather than writing the file
   * directly: this tile already saves that way in view mode, and a second path
   * would diverge on EOL handling and external-change conflicts. The acquired
   * buffer is released again so its refcount can reach zero — holding it open
   * would keep the entry alive for the life of the tile.
   */
  const saveDiffEdit = useCallback(async () => {
    const editor = diffEditorRef.current;
    if (!editor || !diffEditableRef.current || !diffFilePath) return;
    const content = editor.getModel()?.getValue() ?? "";
    const absolute = joinPath(gitRoot, diffFilePath);
    const requestEpoch = diffRequestEpochRef.current;
    setDiffSaving(true);
    try {
      const snap = await fileBufferRegistry.acquire(absolute);
      try {
        fileBufferRegistry.getModel(snap.path)?.setValue(content);
        await fileBufferRegistry.save(snap.path);
      } finally {
        fileBufferRegistry.release(snap.path);
      }
      setDiffDirty(false);
      // Re-read: an edit can change the diff itself (removing an added line
      // makes a hunk disappear), so a stale view would misrepresent the file.
      if (activeDiffMode) {
        await loadDiffSides(
          diffFilePath,
          activeDiffMode,
          takesBaseRef(activeDiffMode) ? customDiffBranch : null,
          requestEpoch,
        );
      }
    } catch (e) {
      setDirError(String(e));
    } finally {
      setDiffSaving(false);
    }
  }, [activeDiffMode, customDiffBranch, diffFilePath, gitRoot, loadDiffSides]);

  // saveDiffEdit changes identity; hold the latest for the Monaco command.
  const saveDiffEditRef = useRef(saveDiffEdit);
  saveDiffEditRef.current = saveDiffEdit;

  useEffect(() => {
    if (!isFocused || activeDiffMode !== "unstaged") return;
    const handleSaveShortcut = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "s" ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      const editor = diffEditorRef.current;
      const target = event.target;
      const isInsideEditor =
        target instanceof Node && editor?.getContainerDomNode().contains(target);
      const isExternalFormControl =
        !isInsideEditor &&
        (target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement);
      if (isExternalFormControl) return;
      if (!editor || (!isInsideEditor && !editor.hasTextFocus())) return;
      event.preventDefault();
      event.stopPropagation();
      void saveDiffEditRef.current();
    };
    window.addEventListener("keydown", handleSaveShortcut, true);
    return () => window.removeEventListener("keydown", handleSaveShortcut, true);
  }, [activeDiffMode, isFocused]);

  const activateDiffMode = useCallback(async (
    diffMode: DiffMode,
    requestedBaseRef?: string | null,
  ) => {
    const baseRef =
      takesBaseRef(diffMode)
        ? requestedBaseRef?.trim() || customDiffBranch
        : null;
    if (takesBaseRef(diffMode) && !baseRef) {
      setDiffError("Choose a target branch for the custom diff.");
      return;
    }
    const requestEpoch = ++diffRequestEpochRef.current;
    const activationId = ++activationIdRef.current;
    activationInFlightRef.current = activationId;
    // Invalidates any event refresh already in flight; this read is newer.
    ++diffListingGenRef.current;
    setActiveDiffMode(diffMode);
    setDiffLoading(true);
    setDiffBefore("");
    setDiffAfter("");
    setDiffError(null);
    try {
      const files = await backend.gitDiffFilesWithStatus(gitRoot, diffMode, baseRef);
      // A failed read only costs the recommendation; the diff still shows.
      const order = workstreamId
        ? await backend.getDiffOrder(workstreamId, gitRoot, diffMode, baseRef).catch(() => null)
        : null;
      if (requestEpoch !== diffRequestEpochRef.current) return;
      setDiffFiles(files);
      setDiffOrder(order);
      const sort = defaultDiffSort(order);
      setDiffSort(sort);
      // If the previously-selected file is still in the new mode's list,
      // keep it; otherwise start at the top of the list as it will be shown.
      const keep = diffFilePath && files.some((f) => f.path === diffFilePath)
        ? diffFilePath
        : sortDiffFiles(files, order, sort)[0]?.file.path ?? "";
      setDiffFilePath(keep);
      if (keep) {
        await loadDiffSides(keep, diffMode, baseRef, requestEpoch);
      }
    } catch (e) {
      if (requestEpoch !== diffRequestEpochRef.current) return;
      console.error("[Explorer] diff error:", e);
      setDiffFiles([]);
      setDiffFilePath("");
      setDiffError(e instanceof Error ? e.message : String(e));
    } finally {
      if (requestEpoch === diffRequestEpochRef.current) setDiffLoading(false);
      if (activationInFlightRef.current === activationId) {
        activationInFlightRef.current = null;
        if (pendingListingRefreshRef.current) {
          pendingListingRefreshRef.current = false;
          runListingRefreshRef.current?.();
        }
      }
    }
  }, [backend, customDiffBranch, gitRoot, diffFilePath, loadDiffSides, workstreamId, setDiffFilePath]);

  const selectDiffFile = useCallback(async (file: string) => {
    if (!activeDiffMode) return;
    const requestEpoch = ++diffRequestEpochRef.current;
    setDiffFilePath(file);
    setDiffLoading(true);
    try {
      await loadDiffSides(
        file,
        activeDiffMode,
        takesBaseRef(activeDiffMode) ? customDiffBranch : null,
        requestEpoch,
      );
    } finally {
      if (requestEpoch === diffRequestEpochRef.current) setDiffLoading(false);
    }
  }, [activeDiffMode, customDiffBranch, loadDiffSides, setDiffFilePath]);

  // Keep the diff pane on a file the filtered list actually shows.
  useEffect(() => {
    if (!diffCommentsOnly || shownDiffFiles.length === 0) return;
    if (shownDiffFiles.some((file) => file.path === diffFilePath)) return;
    void selectDiffFile(shownDiffFiles[0].path);
  }, [diffCommentsOnly, shownDiffFiles, diffFilePath, selectDiffFile]);

  // An agent saving an order while the diff is open takes effect at once.
  useEffect(() => {
    if (!activeDiffMode || !workstreamId) return;
    const baseRef = takesBaseRef(activeDiffMode) ? customDiffBranch : null;
    let cancelled = false;
    // The agent usually edits files and then saves, so the file list is
    // re-read with the order. The open file's sides are left alone: reloading
    // them would throw away unsaved edits in the Unstaged diff.
    const refresh = async () => {
      const listingGen = ++diffListingGenRef.current;
      try {
        const files = await backend.gitDiffFilesWithStatus(gitRoot, activeDiffMode, baseRef);
        const order = await backend.getDiffOrder(workstreamId, gitRoot, activeDiffMode, baseRef).catch(() => null);
        if (cancelled || listingGen !== diffListingGenRef.current) return;
        const sort = defaultDiffSort(order);
        setDiffFiles(files);
        setDiffOrder(order);
        setDiffSort(sort);
        // A successful re-read supersedes any listing error shown before it.
        setDiffError(null);
        if (!files.some((file) => file.path === diffFilePathRef.current)) {
          const first = sortDiffFiles(files, order, sort)[0]?.file.path;
          if (first) void selectDiffFile(first);
          else setDiffFilePath("");
        }
      } catch (error) {
        if (!cancelled && listingGen === diffListingGenRef.current) {
          setDiffError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    const request = () => {
      if (activationInFlightRef.current !== null) {
        pendingListingRefreshRef.current = true;
        return;
      }
      void refresh();
    };
    runListingRefreshRef.current = request;
    const unlisten = listen<{ entity?: string; id?: string }>("state-changed", (event) => {
      if (event.payload?.entity !== "diff_order" || event.payload.id !== workstreamId) return;
      request();
    });
    return () => {
      cancelled = true;
      if (runListingRefreshRef.current === request) runListingRefreshRef.current = null;
      void unlisten.then((stop) => stop());
    };
  }, [activeDiffMode, customDiffBranch, workstreamId, backend, gitRoot, selectDiffFile, setDiffFilePath]);

  const exitDiffMode = useCallback(() => {
    diffRequestEpochRef.current += 1;
    setDiffCommentsOnly(false);
    setDiffOrder(null);
    setActiveDiffMode(null);
    setDiffBefore("");
    setDiffAfter("");
    setDiffFiles([]);
    setDiffFilePath("");
    setDiffError(null);
  }, [setDiffFilePath]);

  // Git log handlers
  const openGitLog = useCallback(async () => {
    setMode("log");
    setLogLoading(true);
    setCommitDiffHash("");
    setLogTracking(null);
    try {
      const [commits, tracking] = await Promise.all([
        backend.gitLog(gitRoot, 50),
        backend.gitBranchTrackingInfo(gitRoot).catch(() => ({ ahead: 0, behind: 0, remoteHeadShort: "" })),
      ]);
      setLogCommits(commits);
      setLogTracking(tracking);
    } catch {
      setLogCommits([]);
    } finally {
      setLogLoading(false);
    }
  }, [backend, gitRoot]);

  const viewCommitDiff = useCallback(async (hash: string) => {
    setCommitDiffHash(hash);
    setLogLoading(true);
    try {
      const diff = await backend.gitShowCommit(gitRoot, hash);
      setEditorSnapshot(null);
      setMode("view");
      setContent(diff);
      setFilePath(`commit:${hash}`);
    } catch {
      setContent("");
    } finally {
      setLogLoading(false);
    }
  }, [backend, gitRoot]);

  // Note: previously had goBackToLog (used by removed back button).
  // Returning to the log is now handled by clicking the Log tab.

  // Git hooks handlers
  const openGitHooks = useCallback(async () => {
    setMode("hooks");
    setHooksLoading(true);
    setHookSelection(null);
    try {
      const hooks = await invoke<Array<{ name: string; path: string; content_preview: string }>>("list_git_hooks", { directory: gitRoot });
      setHooksList(hooks);
    } catch {
      setHooksList([]);
    } finally {
      setHooksLoading(false);
    }
  }, [gitRoot]);

  // Selecting a hook opens it in FileEditorView (loads + saves the real file);
  // we only need to remember which hook is active.
  const viewHookContent = useCallback((hook: { name: string; path: string }) => {
    setHookSelection({ name: hook.name, path: hook.path });
  }, []);

  // ─── Tabs ────────────────────────────────────────────────────────────
  type TabId = "files" | "diff" | "log" | "hooks" | "search" | "comments";
  const activeTab: TabId =
    mode === "comments" ? "comments" :
    mode === "search" ? "search" :
    mode === "log" ? "log" :
    mode === "hooks" ? "hooks" :
    activeDiffMode ? "diff" :
    "files";

  const selectTab = useCallback((tab: TabId) => {
    // For the "files" tab, always reset to plain browse — even if the
    // computed activeTab already says "files" (which happens when the
    // user is in view/audio mode looking at a file). Without this the
    // Files tab is unclickable from those modes, leaving the user stuck.
    // Like "files" below, this runs BEFORE the `tab === activeTab` early return:
    // clicking Comments while already inside it means "back to the list".
    if (tab === "comments") {
      setActiveDiffMode(null);
      setDiffBefore(""); setDiffAfter("");
      setDiffFiles([]);
      setDiffFilePath("");
      setContent(null);
      setFilePath("");
      setEditorSnapshot(null);
      setCommentsNavPath(null);
      setSelectedCommentId(null);
      setMode("comments");
      // The agent writes comments to session.db out-of-band, so there is no
      // subscription to piggyback on — re-read whenever the tab is entered.
      void allComments.reload();
      return;
    }
    if (tab === "files") {
      setActiveDiffMode(null);
      setDiffBefore(""); setDiffAfter("");
      setDiffFiles([]);
      setDiffFilePath("");
      setContent(null);
      setFilePath("");
      setEditorSnapshot(null);
      setAudioUrl(null);
      setAudioBytes(null);
      setAudioTooLarge(false);
      setMode("browse");
      return;
    }
    if (tab === activeTab) return;
    switch (tab) {
      case "diff":
        setMode("browse");
        setContent(null);
        setFilePath("");
        setEditorSnapshot(null);
        activateDiffMode("unstaged");
        break;
      case "log":
        setActiveDiffMode(null);
        setDiffBefore(""); setDiffAfter("");
        setDiffFiles([]);
        setDiffFilePath("");
        openGitLog();
        break;
      case "hooks":
        setActiveDiffMode(null);
        setDiffBefore(""); setDiffAfter("");
        setDiffFiles([]);
        setDiffFilePath("");
        openGitHooks();
        break;
      case "search":
        setActiveDiffMode(null);
        setDiffBefore(""); setDiffAfter("");
        setDiffFiles([]);
        setDiffFilePath("");
        setContent(null);
        setFilePath("");
        setEditorSnapshot(null);
        setMode("search");
        break;
    }
  }, [activeTab, activateDiffMode, openGitLog, openGitHooks, allComments, setDiffFilePath]);

  const hydratedRef = useRef(false);
  // Captures persisted markdown mode/slide for the hydrated file so the
  // FileEditorView can restore present mode + slide on first open. Applies
  // only to the restored file (cleared implicitly once another file opens,
  // since we match on path).
  const restoredMdRef = useRef<{ path: string; mode: "preview" | "edit" | "present"; slideIndex?: number } | null>(null);
  useEffect(() => {
    if (!workstreamVisible || hydratedRef.current) return;
    hydratedRef.current = true;
    const vs = parseViewState(configJson, "repo_explorer");
    if (vs.currentDir) setCurrentDir(vs.currentDir);
    if (vs.openTabs) setOpenTabs(vs.openTabs);
    if (vs.diffLayout) setDiffLayout(vs.diffLayout);
    const tab = vs.activeTab as TabId | undefined;
    if (tab && tab !== "files") {
      if (tab === "diff") {
        const dm = (vs.diffMode as DiffMode | undefined) ?? "unstaged";
        if (vs.customDiffBranch) setCustomDiffBranch(vs.customDiffBranch);
        activateDiffMode(dm, vs.customDiffBranch);
      } else if (tab === "log") {
        const commit = vs.commitHash;
        void openGitLog().then(() => { if (commit) void viewCommitDiff(commit); });
      } else if (tab === "hooks") {
        void openGitHooks();
      } else if (tab === "search") {
        if (vs.searchQuery) setContentSearchQuery(vs.searchQuery);
        setMode("search");
      } else if (tab === "comments") {
        setCommentFilters({
          statuses: vs.commentStatus ? [vs.commentStatus] : [],
          authors: vs.commentAuthor ? [vs.commentAuthor] : [],
          text: vs.commentText ?? "",
        });
        if (vs.selectedCommentId) setSelectedCommentId(vs.selectedCommentId);
        setMode("comments");
      }
    }
    if (vs.filePath && (!tab || tab === "files")) {
      if (vs.mdViewMode) {
        restoredMdRef.current = { path: vs.filePath, mode: vs.mdViewMode, slideIndex: vs.slideIndex };
      }
      void openFile(vs.filePath, "none").catch(() => {});
    }
  }, [workstreamVisible, configJson, activateDiffMode, openGitLog, viewCommitDiff, openGitHooks, openFile]);

  // Restore selected hook once hooksList loads after hooks tab hydration.
  useEffect(() => {
    if (!hydratedRef.current) return;
    if (mode !== "hooks") return;
    if (hookSelection) return;
    if (hooksList.length === 0) return;
    const vs = parseViewState(configJson, "repo_explorer");
    if (vs.hookName) {
      const hook = hooksList.find((h) => h.name === vs.hookName);
      if (hook) viewHookContent(hook);
    }
  }, [hooksList, mode, hookSelection, configJson, viewHookContent]);

  useTileViewStatePersist(
    configJson,
    "repo_explorer",
    {
      activeTab,
      currentDir,
      filePath: shownPath ?? undefined,
      diffMode: activeTab === "diff" && activeDiffMode ? activeDiffMode : undefined,
      customDiffBranch:
        activeTab === "diff" && takesBaseRef(activeDiffMode) && customDiffBranch
          ? customDiffBranch
          : undefined,
      diffLayout: activeTab === "diff" ? diffLayout : undefined,
      hookName: activeTab === "hooks" && hookSelection ? hookSelection.name : undefined,
      searchQuery: activeTab === "search" && contentSearchQuery ? contentSearchQuery : undefined,
      selectedCommentId: activeTab === "comments" && selectedCommentId ? selectedCommentId : undefined,
      commentStatus: activeTab === "comments" ? commentFilters.statuses[0] : undefined,
      commentAuthor: activeTab === "comments" ? commentFilters.authors[0] : undefined,
      commentText: activeTab === "comments" && commentFilters.text ? commentFilters.text : undefined,
      mdViewMode: editorViewState?.mode,
      slideIndex: editorViewState?.mode === "present" ? editorViewState?.slideIndex : undefined,
      openTabs: openTabs.tabs.length > 0 ? openTabs : undefined,
    },
    onConfigChange,
    { enabled: hydratedRef.current },
  );

  // Reset Ctrl+P selection when results change
  useEffect(() => { setFileSearchSelectedIndex(0); }, [fileSearchResults]);

  // Filter entries by search
  const filteredEntries = searchFilter
    ? entries.filter((e) => e.name.toLowerCase().includes(searchFilter.toLowerCase()))
    : entries;

  // ─── Tab bar (rendered above every mode body) ───
  const TABS: Array<{ id: TabId; label: string; icon: React.ComponentType<React.SVGProps<SVGSVGElement>> }> = [
    { id: "files", label: "Files", icon: FolderIcon },
    { id: "diff", label: "Diff", icon: CodeBracketSquareIcon },
    { id: "log", label: "Log", icon: ClockIcon },
    { id: "hooks", label: "Hooks", icon: BoltIcon },
    { id: "search", label: "Search", icon: MagnifyingGlassIcon },
    { id: "comments", label: "Comments", icon: ChatBubbleLeftRightIcon },
  ];
  const tabStrip = (
    <div style={tabBarStyle} data-testid="repo-explorer-tabs">
      {TABS.map((t) => {
        const Icon = t.icon;
        const active = activeTab === t.id;
        return (
          <button
            key={t.id}
            onClick={() => selectTab(t.id)}
            style={{
              ...tabButtonStyle,
              color: active ? "#cdd6f4" : "#6c7086",
              borderBottom: active ? "2px solid #89b4fa" : "2px solid transparent",
              background: active ? "#1e1e2e" : "transparent",
            }}
            data-testid={`repo-explorer-tab-${t.id}`}
            data-active={active ? "true" : "false"}
          >
            <Icon style={{ width: 12, height: 12 }} />
            {t.label}
          </button>
        );
      })}
      <div style={{ flex: 1 }} />
    </div>
  );
  const tabBar = (
    <>
      {tabStrip}
      {activeTab === "files" && (
        <OpenTabsBar
          tabs={openTabs}
          shownPath={shownPath}
          dirtyPath={editorSnapshot?.dirty ? filePath : null}
          onSelect={selectOpenTab}
          onKeep={(path) => setOpenTabs((t) => keepTab(t, path))}
          onClose={(path) => changeTabs((t) => closeOneTab(t, path))}
          onCloseOthers={(path) => { changeTabs((t) => closeOtherTabs(t, path)); if (shownPath !== path) selectOpenTab(path); }}
          onCloseRight={(path) => changeTabs((t) => closeRightTabs(t, path))}
          onCloseAll={() => changeTabs(closeAllTabs)}
          onTogglePin={(path) => setOpenTabs((t) => togglePinTab(t, path))}
          onReveal={revealInTree}
        />
      )}
    </>
  );

  // ─── Ctrl+P Search Overlay (filename search, scoped to tile) ───
  const fileSearchOverlay = showFileSearch ? (
    <div style={searchOverlayStyle} data-testid="file-search-overlay" onClick={closeFileSearch}>
      <div style={searchModalStyle} onClick={(e) => e.stopPropagation()}>
        <input
          ref={fileSearchInputRef}
          type="text"
          value={fileSearchQuery}
          onChange={(e) => setFileSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") closeFileSearch();
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              setFileSearchSelectedIndex((i) => Math.min(fileSearchResults.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setFileSearchSelectedIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              const p = fileSearchResults[fileSearchSelectedIndex];
              if (p) { closeFileSearch(); openFile(p); }
            }
          }}
          placeholder="Search files by name..."
          style={searchInputStyle}
          data-testid="file-search-input"
        />
        <div style={searchResultsStyle}>
          {fileSearchLoading && (
            <div style={{ padding: "8px 12px", color: "#585b70" }}>Searching...</div>
          )}
          {!fileSearchLoading && fileSearchQuery && fileSearchResults.length === 0 && (
            <div style={{ padding: "8px 12px", color: "#585b70" }}>No files found</div>
          )}
          {fileSearchResults.map((path, idx) => {
            const selected = idx === fileSearchSelectedIndex;
            return (
            <div
              key={path}
              onClick={() => { closeFileSearch(); openFile(path); }}
              onMouseEnter={() => setFileSearchSelectedIndex(idx)}
              style={{
                ...searchResultItemStyle,
                background: selected ? "#313244" : "transparent",
              }}
              data-testid={`file-search-result-${idx}`}
              data-selected={selected ? "true" : "false"}
            >
              <span style={{ width: 16, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                <FileIcon name={path.split(/[\\/]/).pop() || path} isDir={false} />
              </span>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12 }}>
                {path}
              </span>
            </div>
            );
          })}
        </div>
      </div>
    </div>
  ) : null;

  const overlays = (
    <>
      {fileSearchOverlay}
      {switcher && <TabSwitcher paths={switcher.paths} index={switcher.index} />}
      {contextMenu && (
        <FileContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          path={contextMenu.path}
          isDir={contextMenu.isDir}
          workstreamId={workstreamId ?? null}
          onClose={() => setContextMenu(null)}
          onNewFile={(name) => createEntry(contextMenu.isDir ? contextMenu.path : currentDir, "file", name)}
          onNewFolder={(name) => createEntry(contextMenu.isDir ? contextMenu.path : currentDir, "folder", name)}
        />
      )}
    </>
  );

  // ─── Diff mode (unified: file list + DiffEditor) ───
  // Render regardless of `mode` so the user lands here as soon as they
  // pick a diff sub-mode, and stays put across mode/file changes.
  const diffModeToolbar = (
    <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 8px", borderBottom: "1px solid #313244", background: "#181825" }}>
      {(["unstaged", "last_commit", "branch_vs_master"] as DiffMode[]).map((dm) => (
        <button
          key={dm}
          onClick={() => activeDiffMode === dm ? exitDiffMode() : activateDiffMode(dm)}
          style={{
            ...toolbarButtonStyle,
            fontSize: 10,
            padding: "2px 6px",
            borderRadius: 3,
            background: activeDiffMode === dm ? "#45475a" : "transparent",
            color: activeDiffMode === dm ? "#cdd6f4" : "#89b4fa",
          }}
          data-testid={`diff-btn-${dm}`}
        >
          {dm === "unstaged" ? "Unstaged" : dm === "last_commit" ? "Last Commit" : "vs Master"}
        </button>
      ))}
      {activeDiffMode === "exact_base" && customDiffBranch && (
        <span
          data-testid="diff-btn-exact_base"
          title={`Changes since ${customDiffBranch}, exactly (no merge base)`}
          style={{ ...toolbarButtonStyle, fontSize: 10, padding: "2px 6px", borderRadius: 3, background: "#45475a", color: "#cdd6f4" }}
        >
          Since {customDiffBranch.slice(0, 7)}
        </span>
      )}
      <select
        aria-label="Custom diff target branch"
        title="Compare the selected branch's merge base with HEAD"
        value={activeDiffMode === "custom_branch" ? customDiffBranch : ""}
        onChange={(event) => {
          const branch = event.target.value;
          if (!branch) return;
          setCustomDiffBranch(branch);
          void activateDiffMode("custom_branch", branch);
        }}
        style={{
          ...toolbarButtonStyle,
          maxWidth: 170,
          fontSize: 10,
          padding: "2px 5px",
          borderRadius: 3,
          background: activeDiffMode === "custom_branch" ? "#45475a" : "#181825",
          color: activeDiffMode === "custom_branch" ? "#cdd6f4" : "#89b4fa",
        }}
      >
        <option value="">Custom branch…</option>
        {diffBranches.map((branch) => (
          <option key={branch} value={branch} disabled={branch === currentBranch}>
            {branch === currentBranch ? `${branch} (current)` : branch}
          </option>
        ))}
      </select>
      {activeDiffMode && diffFilePath && (
        <span
          data-testid="diff-current-file"
          title={diffFilePath}
          style={{
            flex: 1,
            minWidth: 0,
            marginLeft: 8,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 11,
            color: "#cdd6f4",
            fontWeight: 600,
          }}
        >
          {diffFilePath.split(/[\\/]/).filter(Boolean).pop()}
        </span>
      )}
      {diffEditable && diffFilePath && (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {diffDirty && (
            <span
              data-testid="diff-dirty-dot"
              title="Unsaved changes"
              style={{ width: 7, height: 7, borderRadius: "50%", background: "#f9e2af" }}
            />
          )}
          <button
            aria-label="Save diff edit"
            title="Save changes to the working file (Ctrl+S)"
            disabled={!diffDirty || diffSaving}
            onClick={() => void saveDiffEdit()}
            style={{ ...toolbarButtonStyle, fontSize: 10, padding: "2px 6px", borderRadius: 3 }}
          >
            {diffSaving ? "Saving…" : "Save"}
          </button>
          {diffCommentable && (
            <button
              onClick={toggleCommentsVisible}
              disabled={!commentsAvailable}
              title={
                !commentsAvailable
                  ? "Open a Copilot session in this workstream to add inline comments"
                  : commentsEnabled
                    ? "Hide inline comments"
                    : "Show inline comments"
              }
              data-testid="repo-explorer-diff-comments-toggle"
              style={{
                ...toolbarButtonStyle,
                display: "inline-flex",
                alignItems: "center",
                padding: "2px 6px",
                borderRadius: 3,
                background: commentsEnabled ? "#313244" : "transparent",
                color: !commentsAvailable
                  ? "#585b70"
                  : commentsEnabled
                    ? "#a6e3a1"
                    : "#89b4fa",
                cursor: commentsAvailable ? "pointer" : "not-allowed",
              }}
            >
              <ChatBubbleLeftRightIcon style={{ width: 13, height: 13 }} />
            </button>
          )}
          {diffCommentsEnabled && (
            <button
              onClick={() => setHideResolved((v) => !v)}
              title={
                hideResolved
                  ? "Showing open comments only — click to show resolved"
                  : "Hide resolved comments"
              }
              data-testid="repo-explorer-diff-hide-resolved-toggle"
              style={{
                ...toolbarButtonStyle,
                display: "inline-flex",
                alignItems: "center",
                padding: "2px 6px",
                borderRadius: 3,
                background: hideResolved ? "#313244" : "transparent",
                color: hideResolved ? "#a6e3a1" : "#89b4fa",
                cursor: "pointer",
              }}
            >
              {hideResolved ? (
                <EyeSlashIcon style={{ width: 13, height: 13 }} />
              ) : (
                <EyeIcon style={{ width: 13, height: 13 }} />
              )}
            </button>
          )}
        </div>
      )}
      {activeDiffMode && (
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
          {diffOrder ? (
            driftDescription(diffOrder.freshness) && (
              diffOrder.freshness === "files_changed" ? (
                <span
                  data-testid="diff-order-stale"
                  title={driftDescription(diffOrder.freshness) ?? undefined}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    fontSize: 10,
                    padding: "1px 6px",
                    borderRadius: 3,
                    color: "#11111b",
                    background: "#f9e2af",
                  }}
                >
                  <ExclamationTriangleIcon style={{ width: 11, height: 11 }} />
                  stale
                </span>
              ) : (
                <span
                  data-testid="diff-order-edited"
                  title={driftDescription(diffOrder.freshness) ?? undefined}
                  style={{ display: "inline-flex", alignItems: "center", color: "#6c7086" }}
                >
                  <PencilSquareIcon style={{ width: 12, height: 12 }} />
                </span>
              )
            )
          ) : (
            <span
              data-testid="diff-order-hint"
              title="Ask the workstream's Copilot agent for a recommended reading order"
              style={{ fontSize: 10, color: "#6c7086", whiteSpace: "nowrap" }}
            >
              Ask the agent: “{READING_ORDER_PROMPT}”
            </span>
          )}
          <div
            role="group"
            aria-label="Sort files"
            style={{ display: "flex", gap: 2, border: "1px solid #313244", borderRadius: 3, padding: 1 }}
          >
            {(["recommended", "name"] as const).map((sort) => {
              const unavailable = sort === "recommended" && !diffOrder;
              return (
                <button
                  key={sort}
                  onClick={() => setDiffSort(sort)}
                  disabled={unavailable}
                  aria-pressed={diffSort === sort}
                  title={
                    sort === "name"
                      ? "Sort by full path"
                      : unavailable
                        ? `No recommended order yet. Ask the agent: "${READING_ORDER_PROMPT}"`
                        : "Sort in the agent's recommended reading order"
                  }
                  data-testid={`diff-sort-${sort}`}
                  style={{
                    ...toolbarButtonStyle,
                    fontSize: 10,
                    padding: "2px 6px",
                    borderRadius: 2,
                    background: diffSort === sort ? "#45475a" : "transparent",
                    color: unavailable ? "#585b70" : diffSort === sort ? "#cdd6f4" : "#89b4fa",
                    cursor: unavailable ? "not-allowed" : "pointer",
                  }}
                >
                  {sort === "recommended" ? "Recommended" : "Name"}
                </button>
              );
            })}
          </div>
          <button
            onClick={toggleDiffCommentsOnly}
            aria-pressed={diffCommentsOnly}
            title={
              diffCommentsOnly
                ? "Showing only changed code comments — click to show the whole diff"
                : "Review only the code comments this diff adds or changes"
            }
            data-testid="repo-explorer-diff-code-comments"
            style={{
              ...toolbarButtonStyle,
              display: "inline-flex",
              alignItems: "center",
              gap: 3,
              fontSize: 10,
              padding: "2px 6px",
              borderRadius: 3,
              background: diffCommentsOnly ? "#313244" : "transparent",
              color: diffCommentsOnly ? "#a6e3a1" : "#89b4fa",
              cursor: "pointer",
            }}
          >
            <FunnelIcon style={{ width: 12, height: 12 }} />
            Code comments
          </button>
          <span style={{ fontSize: 10, color: "#6c7086" }} data-testid="diff-file-count">
            {diffFiles.length} file{diffFiles.length !== 1 ? "s" : ""} changed
          </span>
          <div style={{ display: "flex", gap: 2, border: "1px solid #313244", borderRadius: 3, padding: 1 }}>
            {(["split", "unified"] as const).map((layout) => (
              <button
                key={layout}
                onClick={() => setDiffLayout(layout)}
                disabled={layout === "split" && diffCommentsOnly}
                title={
                  layout === "split" && diffCommentsOnly
                    ? "Side-by-side is unavailable while showing comments only"
                    : layout === "split" ? "Side-by-side diff" : "Unified diff"
                }
                data-testid={`diff-layout-${layout}`}
                style={{
                  ...toolbarButtonStyle,
                  fontSize: 10,
                  padding: "2px 6px",
                  borderRadius: 2,
                  background: effectiveDiffLayout === layout ? "#45475a" : "transparent",
                  color: layout === "split" && diffCommentsOnly
                    ? "#585b70"
                    : effectiveDiffLayout === layout ? "#cdd6f4" : "#89b4fa",
                }}
              >
                {layout === "split" ? "Split" : "Unified"}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  if (activeDiffMode) {
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        {diffModeToolbar}
        {diffError && (
          <div
            data-testid="diff-error"
            style={{
              padding: "6px 10px",
              borderBottom: "1px solid #f38ba8",
              background: "#30202a",
              color: "#f38ba8",
              fontSize: 11,
            }}
          >
            {diffError}
          </div>
        )}
        <div ref={diffPanel.containerRef} style={{ display: "flex", flex: 1, overflow: "hidden" }}>
          <div style={{ ...diffFilePanelStyle, width: diffPanel.width }} data-testid="diff-file-list">
            {diffLoading && diffFiles.length === 0 && (
              <div style={{ padding: "6px 8px", color: "#585b70", fontSize: 11 }}>Loading...</div>
            )}
            {!diffLoading && diffFiles.length === 0 && (
              <div style={{ padding: "6px 8px", color: "#585b70", fontSize: 11 }}>No changes</div>
            )}
            {diffCommentsOnly && diffFiles.length > 0 && codeCommentCounts === null && (
              <div style={{ padding: "6px 8px", color: "#585b70", fontSize: 11 }}>Scanning for comments…</div>
            )}
            {codeCommentsEmpty && diffFiles.length > 0 && (
              <div style={{ padding: "6px 8px", color: "#585b70", fontSize: 11 }}>No changed code comments</div>
            )}
            {shownDiffRows.map(({ file: f, position }) => {
              const label = diffFileLabel(f.path);
              const threads = diffCommentsOnly
                ? (f.path === diffFilePath ? currentCodeCommentLines.length : codeCommentCounts?.get(f.path))
                : undefined;
              const badgeColor = f.status === "A" ? "#a6e3a1" : f.status === "D" ? "#f38ba8" : f.status === "R" ? "#cba6f7" : "#f9e2af";
              return (
                <div
                  key={f.path}
                  onClick={() => selectDiffFile(f.path)}
                  title={f.path}
                  data-testid="diff-file-item"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "3px 8px",
                    cursor: "pointer",
                    fontSize: 11,
                    color: f.path === diffFilePath ? "#cdd6f4" : "#a6adc8",
                    background: f.path === diffFilePath ? "#313244" : "transparent",
                    // Name first, so the row says which file it is without
                    // scrolling. The row grows to its full content width so the
                    // whole directory stays reachable by scrolling the list
                    // sideways, while still filling the panel for short paths.
                    width: "max-content",
                    minWidth: "100%",
                    boxSizing: "border-box",
                    whiteSpace: "nowrap",
                  }}
                  onMouseEnter={(e) => { if (f.path !== diffFilePath) (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
                  onMouseLeave={(e) => { if (f.path !== diffFilePath) (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                >
                  {position !== null && (
                    <span
                      data-testid="diff-file-position"
                      title={`Position ${position} in the recommended reading order`}
                      style={{ flexShrink: 0, minWidth: 14, textAlign: "right", color: "#6c7086", fontSize: 10 }}
                    >
                      {position}
                    </span>
                  )}
                  <span style={{ color: badgeColor, fontWeight: 600, flexShrink: 0, width: 12, textAlign: "center" }}>{f.status}</span>
                  <span data-testid="diff-file-name" style={{ flexShrink: 0, fontWeight: 600 }}>{label.name}</span>
                  {label.dir && (
                    <span
                      data-testid="diff-file-dir"
                      style={{ color: "#6c7086" }}
                    >
                      - {label.dir}
                    </span>
                  )}
                  {threads !== undefined && (
                    <span
                      data-testid="diff-file-comment-count"
                      title={`${threads} changed comment line${threads === 1 ? "" : "s"}`}
                      style={{ marginLeft: "auto", flexShrink: 0, color: "#a6e3a1", fontSize: 10 }}
                    >
                      {threads}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          <div {...diffPanel.dividerProps} style={diffPanelDividerStyle} />
          <div
            className={diffCommentsEnabled ? INTERACTIVE_ZONES_CLASS : undefined}
            style={{ flex: 1, position: "relative", minWidth: 0 }}
          >
            {codeCommentsEmpty ? (
              <div
                data-testid="diff-code-comments-empty"
                style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", color: "#585b70" }}
              >
                Nothing to review: no change in this diff touches a code comment.
              </div>
            ) : diffFilePath ? (
              <DiffEditor
                height="100%"
                language={detectLanguage(diffFilePath)}
                original={diffBefore}
                modified={diffAfter}
                theme={GITHUB_DARK_DIFF_THEME}
                beforeMount={defineGithubDiffTheme}
                onMount={(editor) => {
                  const modified = editor.getModifiedEditor();
                  const original = editor.getOriginalEditor();
                  queueMicrotask(() => setDiffOriginalEditor(original));
                  editorRef.current = modified;
                  if (diffEditorRef.current !== modified) {
                    diffEditorRef.current = modified;
                    queueMicrotask(() => {
                      setDiffCommentEditor(modified);
                      setDiffEditorReadyToken((token) => token + 1);
                    });
                  }
                  modified.onDidChangeModelContent(() => {
                    if (!diffEditableRef.current) return;
                    // Compare against the loaded content: Monaco also fires
                    // this for programmatic setValue, and treating that as an
                    // edit would show a false unsaved marker.
                    setDiffDirty((modified.getModel()?.getValue() ?? "") !== diffAfterRef.current);
                  });
                }}
                options={{
                  readOnly: !diffEditable,
                  originalEditable: false,
                  minimap: { enabled: false },
                  fontSize: globalTextFont,
                  fontFamily: "'Cascadia Code', 'Consolas', monospace",
                  scrollBeyondLastLine: false,
                  renderSideBySide: effectiveDiffLayout === "split",
                  overviewRulerBorder: false,
                }}
              />
            ) : (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", color: "#585b70" }}>
                {diffFiles.length === 0 ? "No changes in this diff mode" : "Pick a file from the list"}
              </div>
            )}
            <FileCommentsLayer
              key={diffCommentPath ?? "no-diff-comment-file"}
              editor={diffCommentEditor}
              editorReadyToken={diffEditorReadyToken}
              comments={visibleDiffComments}
              enabled={diffCommentsEnabled}
              onAddComment={diffFileComments.add}
              onUpdateComment={diffFileComments.update}
              onReplyComment={diffFileComments.reply}
              onDeleteComment={diffFileComments.remove}
              onSetCommentStatus={diffFileComments.setStatus}
            />
          </div>
        </div>
        {overlays}
      </div>
    );
  }

  // ─── View mode ───
  if (mode === "view") {
    if (fileLoading) {
      return (
        <div ref={containerRef} style={{ ...containerStyle, alignItems: "center", justifyContent: "center" }}>
          {tabBar}
          <div style={{ color: "#585b70" }}>Loading...</div>
          {overlays}
        </div>
      );
    }

    if (!filePath && !fileLoading && !activeDiffMode) {
      return (
        <div ref={containerRef} style={{ ...containerStyle, alignItems: "center", justifyContent: "center" }}>
          {tabBar}
          <div style={{ color: "#585b70" }}>No file loaded — pick one from the Files tab</div>
          {fileError && <div style={errorTextStyle}>{fileError}</div>}
          {overlays}
        </div>
      );
    }

    const isEditorDirty = editorSnapshot?.dirty === true;
    const viewToolbar = (
      <div style={toolbarStyle}>
        <button
          onClick={goToFileFolder}
          style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }}
          title="Go to folder"
          data-testid="repo-explorer-go-to-folder"
        >
          <ChevronUpIcon style={{ width: 16, height: 16 }} />
        </button>
        <button
          onClick={handleNavBack}
          disabled={!navStack || !navCanBack(navStack)}
          style={{
            ...toolbarButtonStyle,
            opacity: !navStack || !navCanBack(navStack) ? 0.35 : 1,
            cursor: !navStack || !navCanBack(navStack) ? "default" : "pointer",
          }}
          title="Previous file in this view"
          data-testid="repo-explorer-nav-back"
        >
          ←
        </button>
        <button
          onClick={handleNavForward}
          disabled={!navStack || !navCanFwd(navStack)}
          style={{
            ...toolbarButtonStyle,
            opacity: !navStack || !navCanFwd(navStack) ? 0.35 : 1,
            cursor: !navStack || !navCanFwd(navStack) ? "default" : "pointer",
          }}
          title="Next file in this view"
          data-testid="repo-explorer-nav-forward"
        >
          →
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden", flex: 1 }}>
          <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4 }} data-testid="repo-explorer-file-title">
            {isMarkdown(filePath)
              ? <DocumentTextIcon style={{ width: 14, height: 14, flexShrink: 0 }} />
              : <DocumentIcon style={{ width: 14, height: 14, flexShrink: 0 }} />
            }
            {isEditorDirty && <span data-testid="repo-explorer-dirty-dot" style={dirtyDotStyle} />}
            {filePath}{isEditorDirty ? "*" : ""}
          </span>
        </div>
        {editorViewState && (
          <MarkdownModeSelector viewState={editorViewState} testIdPrefix="repo-explorer" />
        )}
        {workstreamId && filePath ? (
          <button
            onClick={toggleCommentsVisible}
            disabled={!commentsAvailable}
            style={{
              background: commentsEnabled ? "#313244" : "none",
              border: "none",
              color: !commentsAvailable ? "#585b70" : commentsEnabled ? "#a6e3a1" : "#89b4fa",
              cursor: commentsAvailable ? "pointer" : "not-allowed",
              display: "flex",
              alignItems: "center",
              padding: "2px 4px",
              borderRadius: 3,
            }}
            title={
              !commentsAvailable
                ? "Open a Copilot session in this workstream to add inline comments"
                : commentsEnabled
                  ? "Hide inline comments"
                  : "Show inline comments"
            }
            data-testid="repo-explorer-comments-toggle"
          >
            <ChatBubbleLeftRightIcon style={{ width: 14, height: 14 }} />
          </button>
        ) : null}
        {workstreamId && filePath && commentsEnabled && commentsAvailable ? (
          <button
            onClick={() => setHideResolved((v) => !v)}
            style={{
              background: hideResolved ? "#313244" : "none",
              border: "none",
              color: hideResolved ? "#a6e3a1" : "#89b4fa",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              padding: "2px 4px",
              borderRadius: 3,
            }}
            title={
              hideResolved
                ? `Showing open comments only${resolvedHiddenCount > 0 ? ` (${resolvedHiddenCount} hidden)` : ""} — click to show resolved`
                : "Hide resolved comments"
            }
            data-testid="repo-explorer-hide-resolved-toggle"
          >
            {hideResolved ? (
              <EyeSlashIcon style={{ width: 14, height: 14 }} />
            ) : (
              <EyeIcon style={{ width: 14, height: 14 }} />
            )}
          </button>
        ) : null}
      </div>
    );

    if (shouldUseFileEditor(filePath) && !commitDiffHash) {
      return (
        <div ref={containerRef} style={containerStyle}>
      {tabBar}
          {viewToolbar}
          <div style={{ flex: 1, minHeight: 0 }}>
            <FileEditorView
              key={filePath}
              path={filePath}
              onBack={handleBackToBrowse}
              showHeader={false}
              initialEditorViewState={editorStates[filePath]}
              autoFocus={focusEditorPath === filePath}
              initialPlace={editorStates[filePath] ? undefined : openTabs.places[filePath]}
              onEditorViewStateChange={(viewState, place) => rememberEditorState(filePath, viewState, place)}
              initialViewMode={mdModes[filePath] ?? (restoredMdRef.current?.path === filePath ? restoredMdRef.current.mode : undefined)}
              initialSlideIndex={restoredMdRef.current?.path === filePath ? restoredMdRef.current.slideIndex : undefined}
              initialRevealLine={pendingRevealLineRef.current?.path === filePath ? pendingRevealLineRef.current.line : undefined}
              highlightLine={pendingRevealLineRef.current?.path === filePath ? walkthroughLine : null}
              renderMarkdownPreview={(markdownContent) => (
                <MarkdownView
                  style={markdownContainerStyle}
                  basePath={dirnameOf(filePath)}
                  onLinkClick={handleLinkClick}
                >{markdownContent}</MarkdownView>
              )}
              onSnapshotChange={setEditorSnapshot}
              onViewStateChange={handleEditorViewState}
              comments={visibleFileComments}
              commentsEnabled={commentsEnabled && commentsAvailable}
              onAddComment={fileComments.add}
              onUpdateComment={fileComments.update}
              onReplyComment={fileComments.reply}
              onDeleteComment={fileComments.remove}
              onSetCommentStatus={fileComments.setStatus}
            />
          </div>
          {overlays}
        </div>
      );
    }

    if (!commitDiffHash) {
      return (
        <div ref={containerRef} style={containerStyle}>
      {tabBar}
          {viewToolbar}
          <div style={unsupportedPreviewStyle}>Preview not supported for this file type.</div>
          {overlays}
        </div>
      );
    }

    // Legacy read-only rendering for virtual content such as commit diffs.
    return (
      <div ref={containerRef} style={containerStyle}>
      {tabBar}
        {viewToolbar}
        <div style={{ flex: 1 }}>
          <Editor
            height="100%"
            language="diff"
            value={content ?? ""}
            theme="vs-dark"
            onMount={(editor) => { editorRef.current = editor; }}
            options={{
              readOnly: true,
              minimap: { enabled: false },
              fontSize: globalTextFont,
              fontFamily: "'Cascadia Code', 'Consolas', monospace",
              scrollBeyondLastLine: false,
              wordWrap: "on",
              lineNumbers: "on",
              renderWhitespace: "none",
              overviewRulerBorder: false,
            }}
          />
        </div>
        {overlays}
      </div>
    );
  }

  // ─── SQLite mode ───
  if (mode === "diagram") {
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        <div style={toolbarStyle}>
          <button
            onClick={goToFileFolder}
            style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }}
            title="Go to folder"
            data-testid="repo-explorer-go-to-folder"
          >
            <ChevronUpIcon style={{ width: 16, height: 16 }} />
          </button>
          <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4, flex: 1 }}>
            <PencilSquareIcon style={{ width: 14, height: 14, flexShrink: 0, color: "#cba6f7" }} />
            {filePath}
          </span>
        </div>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, position: "relative" }}>
          <ExcalidrawFileView key={filePath} path={filePath} />
        </div>
        {overlays}
      </div>
    );
  }

  if (mode === "sqlite") {
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        <div style={toolbarStyle}>
          <button
            onClick={goToFileFolder}
            style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }}
            title="Go to folder"
            data-testid="repo-explorer-go-to-folder"
          >
            <ChevronUpIcon style={{ width: 16, height: 16 }} />
          </button>
          <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4, flex: 1 }}>
            <TableCellsIcon style={{ width: 14, height: 14, flexShrink: 0, color: "#89b4fa" }} />
            {filePath}
          </span>
        </div>
        <div style={{ flex: 1, overflow: "hidden", display: "flex", flexDirection: "column", minHeight: 0 }}>
          <SqliteTableView ops={fileSqliteOps(filePath)} limit={200} />
        </div>
        {overlays}
      </div>
    );
  }

  // ─── Audio mode ───
  if (mode === "audio") {
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        <div style={toolbarStyle}>
          <button
            onClick={goToFileFolder}
            style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }}
            title="Go to folder"
            data-testid="repo-explorer-go-to-folder"
          >
            <ChevronUpIcon style={{ width: 16, height: 16 }} />
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden", flex: 1 }}>
            <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4 }}>
              <MusicalNoteIcon style={{ width: 14, height: 14, color: "#cba6f7", flexShrink: 0 }} />
              {filePath}
            </span>
          </div>
        </div>
        {audioTooLarge ? (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24, gap: 12, color: "#cdd6f4" }}>
            <MusicalNoteIcon style={{ width: 36, height: 36, color: "#cba6f7" }} />
            <div data-testid="audio-too-large" style={{ fontSize: 13, color: "#f9e2af", textAlign: "center" }}>
              File is too large to preview ({formatBytes(audioSizeBytes)} &gt; {formatBytes(AUDIO_SIZE_LIMIT_BYTES)}).
            </div>
            <div style={{ fontSize: 11, color: "#6c7086", wordBreak: "break-all", textAlign: "center", maxWidth: 480 }}>
              {filePath}
            </div>
            <button
              onClick={() => openPath(filePath).catch(() => {})}
              data-testid="audio-open-system-large"
              style={{
                background: "#313244",
                border: "1px solid #45475a",
                borderRadius: 4,
                color: "#cdd6f4",
                cursor: "pointer",
                fontSize: 12,
                padding: "6px 14px",
              }}
            >
              Open in system player
            </button>
          </div>
        ) : audioUrl ? (
          <div style={{ flex: 1, overflow: "hidden" }}>
            <AudioPlayer
              url={audioUrl}
              path={filePath}
              sizeBytes={audioSizeBytes}
              audioBytes={audioBytes}
              isFocused={isFocused}
            />
          </div>
        ) : (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#585b70" }}>
            {fileLoading ? "Loading audio…" : fileError ? fileError : "No audio loaded"}
          </div>
        )}
        {overlays}
      </div>
    );
  }

  // ─── Image mode ───
  if (mode === "image") {
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        <div style={toolbarStyle}>
          <button
            onClick={goToFileFolder}
            style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }}
            title="Go to folder"
            data-testid="repo-explorer-go-to-folder"
          >
            <ChevronUpIcon style={{ width: 16, height: 16 }} />
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden", flex: 1 }}>
            <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4 }}>
              <DocumentIcon style={{ width: 14, height: 14, color: "#f5c2e7", flexShrink: 0 }} />
              {filePath}
            </span>
            <span style={{ fontSize: 11, color: "#6c7086", marginLeft: 8 }}>
              {formatBytes(imageSizeBytes)}
            </span>
          </div>
        </div>
        {imageUrl ? (
          <ZoomableImage testid="image-preview" src={imageUrl} alt={filePath} />
        ) : (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#585b70" }}>
            {fileLoading ? "Loading image…" : fileError ? fileError : "No image loaded"}
          </div>
        )}
        {overlays}
      </div>
    );
  }

  // ─── PDF mode ───
  if (mode === "pdf") {
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        <div style={toolbarStyle}>
          <button
            onClick={goToFileFolder}
            style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }}
            title="Go to folder"
            data-testid="repo-explorer-go-to-folder"
          >
            <ChevronUpIcon style={{ width: 16, height: 16 }} />
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden", flex: 1 }}>
            <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4 }}>
              <DocumentIcon style={{ width: 14, height: 14, color: "#f5c2e7", flexShrink: 0 }} />
              {filePath}
            </span>
            <span style={{ fontSize: 11, color: "#6c7086", marginLeft: 8 }}>
              {formatBytes(pdfSizeBytes)}
            </span>
          </div>
        </div>
        {pdfUrl ? (
          <PdfViewer testid="pdf-preview" src={pdfUrl} title={filePath} />
        ) : (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#585b70" }}>
            {fileLoading ? "Loading PDF…" : fileError ? fileError : "No PDF loaded"}
          </div>
        )}
        {overlays}
      </div>
    );
  }

  // ─── Log mode ───
  if (mode === "log") {
    const hasTracking = logTracking && (logTracking.ahead > 0 || logTracking.behind > 0 || logTracking.remoteHeadShort);
    return (
      <div ref={containerRef} style={containerStyle}>
      {tabBar}
        <div style={toolbarStyle}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden", flex: 1 }}>
            <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4, color: "#f9e2af" }}>
              <ClockIcon style={{ width: 14, height: 14, flexShrink: 0 }} />
              Git Log{currentBranch ? ` — ${currentBranch}` : ""}
            </span>
            {hasTracking && logTracking && (
              <span data-testid="log-tracking-summary" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10 }}>
                {logTracking.ahead > 0 && (
                  <span title={`${logTracking.ahead} commit(s) on local not on origin/${currentBranch ?? ""}`}
                    style={{ color: "#a6e3a1", background: "#1e1e2e", border: "1px solid #313244", borderRadius: 4, padding: "1px 6px" }}>
                    ↑{logTracking.ahead}
                  </span>
                )}
                {logTracking.behind > 0 && (
                  <span title={`${logTracking.behind} commit(s) on origin/${currentBranch ?? ""} not on local`}
                    style={{ color: "#f38ba8", background: "#1e1e2e", border: "1px solid #313244", borderRadius: 4, padding: "1px 6px" }}>
                    ↓{logTracking.behind}
                  </span>
                )}
                {logTracking.ahead === 0 && logTracking.behind === 0 && logTracking.remoteHeadShort && (
                  <span title={`in sync with origin/${currentBranch ?? ""}`}
                    style={{ color: "#94e2d5", background: "#1e1e2e", border: "1px solid #313244", borderRadius: 4, padding: "1px 6px" }}>
                    ✓ synced
                  </span>
                )}
              </span>
            )}
          </div>
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: "4px 0" }}>
          {logLoading && (
            <div style={{ padding: "8px 12px", color: "#585b70" }}>Loading log...</div>
          )}
          {!logLoading && logCommits.length === 0 && (
            <div style={{ padding: "8px 12px", color: "#585b70" }}>No commits found</div>
          )}
          {logCommits.map((c) => {
            const isRemoteHead = !!logTracking?.remoteHeadShort && c.short_hash === logTracking.remoteHeadShort;
            return (
              <div
                key={c.hash}
                onClick={() => viewCommitDiff(c.hash)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                  padding: "6px 12px",
                  cursor: "pointer",
                  borderBottom: "1px solid #181825",
                  borderLeft: isRemoteHead ? "3px solid #89b4fa" : "3px solid transparent",
                }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#313244"; }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                data-testid={`log-commit-${c.short_hash}`}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ color: "#f9e2af", fontFamily: "monospace", fontSize: 11, flexShrink: 0 }}>
                    {c.short_hash}
                  </span>
                  {isRemoteHead && currentBranch && (
                    <span
                      data-testid="log-remote-head-badge"
                      title={`origin/${currentBranch} points here`}
                      style={{ color: "#89b4fa", background: "#1e1e2e", border: "1px solid #45475a", borderRadius: 3, padding: "0 4px", fontSize: 9, fontFamily: "monospace", flexShrink: 0 }}
                    >
                      origin/{currentBranch}
                    </span>
                  )}
                  <span style={{ color: "#cdd6f4", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {c.message}
                  </span>
                </div>
                <div style={{ color: "#585b70", fontSize: 10 }}>
                  {c.author} · {c.date}
                </div>
              </div>
            );
          })}
        </div>
        {overlays}
      </div>
    );
  }

  // ─── Search mode (content / "search all files") ───
  if (mode === "search") {
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
          <RepoContentSearch
            currentDir={currentDir}
            initialQuery={contentSearchQuery}
            onQueryChange={setContentSearchQuery}
            onOpenMatch={(path, line) => {
              pendingRevealLineRef.current = { path, line };
              void openFile(path);
            }}
          />
        </div>
        {overlays}
      </div>
    );
  }

  // ─── Comments mode (cross-file comment navigation) ───
  if (mode === "comments") {
    const commentsFile = commentsNavPath;
    return (
      <div ref={containerRef} style={containerStyle}>
        {tabBar}
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 8px", borderBottom: "1px solid #313244" }}>
          <span style={{ fontSize: 11, color: "#a6adc8" }}>
            {allComments.comments.length} comment{allComments.comments.length === 1 ? "" : "s"}
          </span>
          {commentsFile && (
            <span
              data-testid="comments-current-file"
              title={commentsFile}
              style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11, color: "#cdd6f4", fontWeight: 600 }}
            >
              {commentsFile.split(/[\\/]/).filter(Boolean).pop()}
            </span>
          )}
          <div style={{ flex: 1 }} />
          <button
            data-testid="comments-refresh"
            onClick={() => void allComments.reload()}
            title="Re-read comments from the session database"
            style={{ ...toolbarButtonStyle, fontSize: 10, padding: "2px 6px", borderRadius: 3 }}
          >
            {allComments.loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        {allComments.error && (
          <div style={{ padding: "4px 8px", fontSize: 11, color: "#f38ba8" }}>{allComments.error}</div>
        )}
        <div style={{ flex: 1, minHeight: 0, display: "flex", overflow: "hidden" }}>
          <CommentsPanel
            comments={allComments.comments}
            selectedId={selectedCommentId}
            unbound={allComments.unbound}
            filters={commentFilters}
            onFiltersChange={setCommentFilters}
            fileLines={
              commentsFile && commentsFileLines
                ? { [toRepoRelative(rootDir ?? "", commentsFile)]: commentsFileLines }
                : undefined
            }
            onSelect={(comment) => {
              setSelectedCommentId(comment.id);
              const absolute = joinPath(rootDir ?? currentDir, comment.file);
              // Same reveal channel the Search tab and walkthrough use.
              pendingRevealLineRef.current = { path: absolute, line: comment.anchor_line_start };
              // Deliberately NOT openFile(): it always setMode()s, which would
              // drop us into the full-tile View branch and destroy this tab's
              // two-pane layout. FileEditorView acquires the file itself from
              // the buffer registry, so the path alone is enough.
              setCommentsNavPath(absolute);
            }}
            onDelete={
              workstreamId
                ? (root) => {
                    const replies = allComments.comments.filter(
                      (c) => c.parent_id === root.id,
                    ).length;
                    const suffix = replies > 0 ? ` and its ${replies} repl${replies === 1 ? "y" : "ies"}` : "";
                    if (!window.confirm(`Delete this comment${suffix}?`)) return;

                    void backend
                      .deleteSessionFileCommentThread(workstreamId, root.id)
                      .then(() => {
                        // Clear the open file when the thread being viewed is
                        // the one deleted, or the pane keeps showing a comment
                        // that no longer exists.
                        if (selectedCommentId === root.id) {
                          setSelectedCommentId(null);
                          setCommentsNavPath(null);
                        }
                        return Promise.all([allComments.reload(), fileComments.reload()]);
                      })
                      .catch((e: unknown) => {
                        // A silent failure here looks exactly like a delete
                        // that worked but did not refresh.
                        window.alert(
                          `Could not delete the comment: ${e instanceof Error ? e.message : String(e)}`,
                        );
                      });
                  }
                : undefined
            }
            onDeleteAll={
              workstreamId
                ? (roots) => {
                    if (roots.length === 0) return;
                    const replies = allComments.comments.filter(
                      (c) => c.parent_id !== null && roots.some((r) => r.id === c.parent_id),
                    ).length;
                    const suffix =
                      replies > 0
                        ? ` and ${replies} repl${replies === 1 ? "y" : "ies"}`
                        : "";
                    // Bulk and irreversible, so the count is named rather than
                    // left as "all".
                    if (
                      !window.confirm(
                        `Delete ${roots.length} comment${roots.length === 1 ? "" : "s"}${suffix}? This cannot be undone.`,
                      )
                    ) {
                      return;
                    }

                    // Sequential rather than Promise.all: these hit one SQLite
                    // file, and a partial failure should stop rather than fire
                    // every remaining delete at a backend already erroring.
                    void (async () => {
                      try {
                        for (const root of roots) {
                          await backend.deleteSessionFileCommentThread(workstreamId, root.id);
                        }
                      } catch (e: unknown) {
                        window.alert(
                          `Could not delete every comment: ${e instanceof Error ? e.message : String(e)}`,
                        );
                      } finally {
                        // Reload regardless: a partial delete still changed the
                        // list, and leaving it stale would show comments that
                        // no longer exist.
                        if (selectedCommentId && roots.some((r) => r.id === selectedCommentId)) {
                          setSelectedCommentId(null);
                          setCommentsNavPath(null);
                        }
                        await Promise.all([allComments.reload(), fileComments.reload()]);
                      }
                    })();
                  }
                : undefined
            }
          />
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
            {!commentsFile && (
              <div style={{ margin: "auto", color: "#585b70", fontSize: 12 }}>
                {allComments.unbound
                  ? "No linked Copilot session."
                  : allComments.comments.length === 0
                    ? "No comments in this workstream yet."
                    : "Pick a comment to see it in context"}
              </div>
            )}
            {commentsFile && (
              <FileEditorView
                key={commentsFile}
                path={commentsFile}
                showHeader={false}
                initialRevealLine={
                  pendingRevealLineRef.current?.path === commentsFile
                    ? pendingRevealLineRef.current.line
                    : undefined
                }
                onSnapshotChange={handleCommentsSnapshot}
                // Comments are ALWAYS on in this tab; it never mutates the
                // shared toggle used by the Files/Diff tabs.
                commentsEnabled
                comments={fileComments.comments}
                focusedCommentId={selectedCommentId}
                onAddComment={(start, end, anchorText, body) =>
                  fileComments.add(start, end, anchorText, body).then(() => { void allComments.reload(); })
                }
                onUpdateComment={(id, body) =>
                  fileComments.update(id, body).then(() => { void allComments.reload(); })
                }
                onReplyComment={(parentId, body) =>
                  fileComments.reply(parentId, body).then(() => { void allComments.reload(); })
                }
                onDeleteComment={(id) =>
                  fileComments.remove(id).then(() => { void allComments.reload(); })
                }
                onSetCommentStatus={(id, status) =>
                  fileComments.setStatus(id, status).then(() => { void allComments.reload(); })
                }
                onBack={() => { setCommentsNavPath(null); setContent(null); setFilePath(""); }}
                // Only offered here: this is where a comment anchored to a
                // file that no longer exists actually surfaces, and it is the
                // one place the user can otherwise do nothing but go Back.
                onDeleteStaleComment={
                  selectedCommentId && workstreamId
                    ? () => {
                        if (
                          !window.confirm(
                            "Delete this comment and its replies? The file it points at could not be opened.",
                          )
                        ) {
                          return;
                        }
                        void backend
                          .deleteSessionFileCommentThread(workstreamId, selectedCommentId)
                          .then(() => {
                            setSelectedCommentId(null);
                            setCommentsNavPath(null);
                            return allComments.reload();
                          })
                          .catch((e: unknown) => {
                            // Surfacing this matters: a silent failure here
                            // looks identical to a successful delete that did
                            // not refresh.
                            window.alert(
                              `Could not delete the comment: ${e instanceof Error ? e.message : String(e)}`,
                            );
                          });
                      }
                    : undefined
                }
              />
            )}
          </div>
        </div>
        {overlays}
      </div>
    );
  }

  // ─── Hooks mode ───
  if (mode === "hooks") {
    const hookDirty = editorSnapshot?.dirty === true;
    return (
      <div ref={containerRef} style={containerStyle}>
      {tabBar}
        <div style={toolbarStyle}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden", flex: 1 }}>
            <span style={{ ...pathTextStyle, display: "flex", alignItems: "center", gap: 4, color: "#f5c2e7" }}>
              <BoltIcon style={{ width: 14, height: 14, flexShrink: 0 }} />
              Git Hooks
            </span>
          </div>
        </div>
        <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
          {/* Hooks list */}
          <div style={{ width: hookSelection ? 200 : "100%", borderRight: hookSelection ? "1px solid #313244" : "none", overflowY: "auto", flexShrink: 0 }}>
            {hooksLoading && (
              <div style={{ padding: "8px 12px", color: "#585b70" }}>Loading hooks...</div>
            )}
            {!hooksLoading && hooksList.length === 0 && (
              <div style={{ padding: "8px 12px", color: "#585b70" }}>No active hooks found</div>
            )}
            {hooksList.map((hook) => (
              <div
                key={hook.path}
                onClick={() => viewHookContent(hook)}
                style={{
                  padding: "6px 12px",
                  cursor: "pointer",
                  borderBottom: "1px solid #181825",
                  background: hookSelection?.name === hook.name ? "#313244" : "transparent",
                }}
                onMouseEnter={(e) => { if (hookSelection?.name !== hook.name) (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
                onMouseLeave={(e) => { if (hookSelection?.name !== hook.name) (e.currentTarget as HTMLElement).style.background = "transparent"; }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <BoltIcon style={{ width: 12, height: 12, color: "#f5c2e7", flexShrink: 0 }} />
                  <span style={{ color: "#cdd6f4", fontSize: 12, fontWeight: 500 }}>{hook.name}</span>
                </div>
                <div style={{ color: "#585b70", fontSize: 10, marginTop: 2, marginLeft: 18, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {hook.content_preview}
                </div>
              </div>
            ))}
          </div>
          {/* Hook editor — same FileEditorView (Ctrl+S / autosave) as any file */}
          {hookSelection && (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid #313244" }}>
                {hookDirty && <span data-testid="repo-explorer-hook-dirty-dot" style={dirtyDotStyle} />}
                <span data-testid="repo-explorer-hook-title" style={{ color: "#cdd6f4", fontSize: 12, fontWeight: 500, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {hookSelection.name}{hookDirty ? "*" : ""}
                </span>
              </div>
              <div style={{ flex: 1, minHeight: 0 }}>
                <FileEditorView
                  key={hookSelection.path}
                  path={hookSelection.path}
                  onBack={() => setHookSelection(null)}
                  showHeader={false}
                  onSnapshotChange={setEditorSnapshot}
                />
              </div>
            </div>
          )}
        </div>
        {overlays}
      </div>
    );
  }

  // ─── Browse mode ───

  return (
    <div ref={containerRef} style={containerStyle} data-testid="tile-explorer">
      {tabBar}
      {/* Path bar */}
      <div style={toolbarStyle}>
        <button onClick={navigateUp} style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }} title="Go up">
          <ChevronUpIcon style={{ width: 16, height: 16 }} />
        </button>
        <span style={{ ...pathTextStyle, flex: 1 }}>
          {currentDir}
        </span>
        {currentBranch && (
          <span
            style={{
              display: "flex",
              alignItems: "center",
              gap: 3,
              fontSize: 10,
              color: "#a6e3a1",
              background: "#1e1e2e",
              border: "1px solid #313244",
              borderRadius: 4,
              padding: "1px 6px",
              flexShrink: 0,
            }}
            data-testid="branch-badge"
          >
            <CodeBracketSquareIcon style={{ width: 12, height: 12 }} />
            {currentBranch}
          </span>
        )}
        <button onClick={() => loadDir(currentDir)} style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }} title="Refresh">
          <ArrowPathIcon style={{ width: 14, height: 14 }} />
        </button>
        <button
          onClick={async (e) => { e.stopPropagation(); await handleBrowseDialog(); }}
          style={{ ...toolbarButtonStyle, display: "flex", alignItems: "center" }}
          title="Browse file..."
        >
          <FolderOpenIcon style={{ width: 16, height: 16 }} />
        </button>
      </div>

      {/* Search bar */}
      <div style={{
        padding: "3px 8px",
        background: "#181825",
        borderBottom: "1px solid #313244",
        flexShrink: 0,
      }}>
        <input
          type="text"
          value={searchFilter}
          onChange={(e) => setSearchFilter(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
          placeholder="Filter files..."
          style={{
            width: "100%",
            background: "#313244",
            border: "1px solid #45475a",
            borderRadius: 3,
            color: "#cdd6f4",
            padding: "3px 8px",
            fontSize: 11,
            fontFamily: "monospace",
            outline: "none",
          }}
        />
      </div>

      {/* File list */}
      <div
        style={{ flex: 1, overflowY: "auto", padding: "4px 0" }}
        onContextMenu={(e) => {
          // Only when the click is on the empty list background, not an entry.
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          setContextMenu({ x: e.clientX, y: e.clientY, path: currentDir, isDir: true });
        }}
      >
        {dirLoading && (
          <div style={{ padding: "8px 12px", color: "#585b70" }}>Loading...</div>
        )}
        {dirError && (
          <div style={{ padding: "8px 12px", color: "#f38ba8", fontSize: 11 }}>{dirError}</div>
        )}
        {!dirLoading && filteredEntries.length === 0 && !dirError && (
          <div
            style={{ padding: "8px 12px", color: "#585b70" }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setContextMenu({ x: e.clientX, y: e.clientY, path: currentDir, isDir: true });
            }}
          >
            {searchFilter ? "No matches" : "Empty directory"}
          </div>
        )}
        {filteredEntries.map((entry) => (
          <div
            key={entry.name}
            data-testid="file-tree-item"
            data-path={entry.fullPath}
            data-revealed={entry.fullPath === revealedPath ? "true" : undefined}
            ref={entry.fullPath === revealedPath ? (el) => el?.scrollIntoView?.({ block: "nearest" }) : undefined}
            onClick={() => handleEntryClick(entry)}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setContextMenu({ x: e.clientX, y: e.clientY, path: entry.fullPath, isDir: entry.isDir });
            }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "3px 12px",
              cursor: "pointer",
              color: entry.isDir ? "#89b4fa" : "#cdd6f4",
              fontWeight: entry.isDir ? 500 : 400,
              fontSize: 13,
              background: entry.fullPath === revealedPath ? "#313244" : "transparent",
              boxShadow: entry.fullPath === revealedPath ? "inset 2px 0 0 #cba6f7" : undefined,
            }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#313244"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = entry.fullPath === revealedPath ? "#313244" : "transparent"; }}
          >
            <span style={{ width: 20, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <FileIcon name={entry.name} isDir={entry.isDir} />
            </span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {entry.name}
            </span>
          </div>
        ))}
      </div>
      {overlays}
    </div>
  );
}

// ─── Shared styles ───

const containerStyle: React.CSSProperties = {
  width: "100%",
  height: "100%",
  display: "flex",
  flexDirection: "column",
  background: "#1e1e2e",
  color: "#cdd6f4",
  fontFamily: "monospace",
  fontSize: 12,
  position: "relative",
};

const tabBarStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "stretch",
  gap: 0,
  background: "#11111b",
  borderBottom: "1px solid #313244",
  flexShrink: 0,
  padding: "0 4px",
};

const tabButtonStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  background: "transparent",
  border: "none",
  padding: "5px 10px",
  cursor: "pointer",
  fontSize: 11,
  fontFamily: "inherit",
};

const toolbarStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  padding: "4px 8px",
  background: "#181825",
  borderBottom: "1px solid #313244",
  flexShrink: 0,
};

const toolbarButtonStyle: React.CSSProperties = {
  background: "none",
  border: "none",
  color: "#89b4fa",
  cursor: "pointer",
  fontSize: 12,
  padding: "0 4px",
};

const pathTextStyle: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "#585b70",
  fontSize: 11,
};

const errorTextStyle: React.CSSProperties = {
  color: "#f38ba8",
  fontSize: 11,
  marginTop: 4,
};

const markdownContainerStyle: React.CSSProperties = {
  flex: 1,
  overflowY: "auto",
};

const dirtyDotStyle: React.CSSProperties = {
  width: 7,
  height: 7,
  borderRadius: "50%",
  background: "#f9e2af",
  flexShrink: 0,
};

const unsupportedPreviewStyle: React.CSSProperties = {
  flex: 1,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "#585b70",
  padding: 24,
  textAlign: "center",
};

const searchOverlayStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  background: "rgba(0, 0, 0, 0.5)",
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "center",
  paddingTop: 40,
  zIndex: 100,
};

const searchModalStyle: React.CSSProperties = {
  width: "80%",
  maxWidth: 500,
  background: "#1e1e2e",
  border: "1px solid #45475a",
  borderRadius: 6,
  overflow: "hidden",
  boxShadow: "0 8px 32px rgba(0,0,0,0.5)",
};

const searchInputStyle: React.CSSProperties = {
  width: "100%",
  background: "#181825",
  border: "none",
  borderBottom: "1px solid #313244",
  color: "#cdd6f4",
  padding: "10px 14px",
  fontSize: 13,
  fontFamily: "monospace",
  outline: "none",
  boxSizing: "border-box",
};

const searchResultsStyle: React.CSSProperties = {
  maxHeight: 300,
  overflowY: "auto",
};

const searchResultItemStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "5px 14px",
  cursor: "pointer",
  color: "#cdd6f4",
};

const CODE_COMMENT_SCAN_CONCURRENCY = 6;
const DIFF_COMMENTS_ONLY_SOURCE = "workstreams.diff-comments-only";
interface HiddenAreasEditor {
  setHiddenAreas?: (ranges: LineRange[], source?: unknown) => void;
  getModel: () => { getLineCount: () => number } | null;
}

const diffPanelDividerStyle: React.CSSProperties = {
  width: 5,
  flexShrink: 0,
  cursor: "col-resize",
  touchAction: "none",
  background: "#313244",
  borderLeft: "2px solid #181825",
  borderRight: "2px solid #1e1e2e",
  boxSizing: "border-box",
};

const diffFilePanelStyle: React.CSSProperties = {
  minWidth: 120,
  background: "#181825",
  overflowY: "auto",
  overflowX: "auto",
  flexShrink: 0,
};
