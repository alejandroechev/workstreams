/**
 * The Pair Pilot tile (ADR 051, ADR 052, ADR 054): a Copilot agent drives —
 * typing code at human pace and explaining it aloud — while you navigate
 * from the ask box, follow the present through subtitles, chapter cards and
 * a player with a chapter timeline, see the agent's changes marked in the
 * editor, and open Changes, Files (ADR 061), Chat, Tools and Settings from
 * the right rail.
 * The controller (domain) runs the tools here in the tile; the engine is the
 * backend's {@link PairPilotPort} (native SDK, or the fake pair agent).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HandRaisedIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useBackend } from "../backend/context";
import { PairController, type PairSnapshot } from "../domain/pair-pilot/controller";
import { PauseGate, realClock } from "../domain/pair-pilot/pacing";
import { WebSpeaker, browserSpeechDeps, clampRate, DEFAULT_RATE } from "../domain/pair-pilot/speech";
import { nativeSpeechDeps } from "../domain/pair-pilot/native-speech";
import { DEFAULT_PAIR_MODEL, type PairTileConfig } from "../domain/pair-pilot/types";
import { baseSpeed, captionSize, fileListEntries, isNarrow, playerStatus, readPane, togglePane, touchRecent, type PaneId } from "../domain/pair-pilot/view";
import { comboLabel, matchShortcut, overridesOf, resolveKeymap, shortcutDef, shortcutHint, type Keymap, type ShortcutId } from "../domain/pair-pilot/shortcuts";
import { ShortcutsPane } from "./pair-pilot/ShortcutsPane";
import { statOf } from "../domain/pair-pilot/diff";
import { AuthorMemo, LiveMarks, lineAt } from "../domain/pair-pilot/marks";
import { normalizeRel } from "../domain/pair-pilot/paths";
import { BaselineMemo, type ChangeBaseline } from "../domain/pair-pilot/timeline";
import { ConfigPersister } from "../domain/pair-pilot/persist";
import { chipLabel, type SelectionChip } from "../domain/pair-pilot/context";
import { getAppSettings, getPairDefaults, sanitizePairDefaults, setPairDefaults, subscribePairDefaults } from "../domain/app-settings";
import { pairActivity } from "../domain/session-switch";
import { pairRunning } from "../domain/pair-pilot/running";
import { AskBox, type EditorSelection, Pane, PairEditor, Rail, SettingsPane, StartScreen, ToolsPane, Transcript, type VoiceOption } from "./pair-pilot/PairPanels";
import { AgentStrip, PlayerBar, Subtitles } from "./pair-pilot/Player";
import { BASELINES, FileHeader, MARK_MODES, NAVIGATOR_COLOR, readBaseline, readMarkMode, type MarkMode } from "./pair-pilot/FileHeader";
import { ChangesPane } from "./pair-pilot/ChangesPane";
import { FilesPane } from "./pair-pilot/FilesPane";
import { EditCard, ThinkingCard } from "./pair-pilot/Overlays";
import RepoExplorerTile from "./RepoExplorerTile";
import { BoardsPane } from "./pair-pilot/BoardsPane";
import { BoardBar } from "./pair-pilot/BoardBar";
import { NotesPreview } from "./pair-pilot/NotesPreview";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ReviewBar, ReviewPane, type ReviewActions } from "./pair-pilot/ReviewPane";
import { SketchBoard, type SketchBoardHandle } from "./pair-pilot/SketchBoard";
import { renderBoard } from "./pair-pilot/board-render";
import { boardNameOf, boardPath, emptySceneJson, isBoardPath, sameBoardName } from "../domain/pair-pilot/boards";
import type { KeyEdit } from "../domain/pair-pilot/board-edits";

interface Props {
  tileId: string;
  workstreamDir: string | null;
  isFocused: boolean;
  workstreamVisible?: boolean;
  configJson?: string;
  onConfigChange?(configJson: string): void;
}

/** The persisted `pair` part of the tile config. */
export function readPairConfig(configJson: string | undefined): PairTileConfig {
  try {
    const cfg = JSON.parse(configJson || "{}");
    return cfg && typeof cfg.pair === "object" && cfg.pair ? (cfg.pair as PairTileConfig) : {};
  } catch {
    return {};
  }
}

export function writePairConfig(configJson: string | undefined, pair: PairTileConfig): string {
  let cfg: Record<string, unknown>;
  try {
    cfg = JSON.parse(configJson || "{}") ?? {};
  } catch {
    cfg = {};
  }
  return JSON.stringify({ ...cfg, pair });
}

const PERSIST_MS = 400;
const bannerBtn: React.CSSProperties = { background: "transparent", border: "1px solid #94e2d5", borderRadius: 4, color: "#94e2d5", fontSize: 11, padding: "1px 6px", cursor: "pointer", whiteSpace: "nowrap" };
/** How often the player redraws while a chapter card counts down. */
const CARD_TICK_MS = 100;
const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent || "");
const PANE_SHORTCUT: Record<Exclude<PaneId, "review">, ShortcutId> = { changes: "paneChanges", files: "openFile", boards: "paneBoards", chat: "paneChat", tools: "paneTools", settings: "paneSettings", shortcuts: "paneShortcuts" };

export default function PairPilotTile({ tileId, workstreamDir, isFocused, workstreamVisible, configJson, onConfigChange }: Props) {
  if (!workstreamDir) {
    return <div style={{ padding: 16, color: "#f38ba8" }}>Pair Pilot needs a workstream folder to work in.</div>;
  }
  return (
    <PairPilotSession
      tileId={tileId}
      workspace={workstreamDir}
      isFocused={isFocused}
      workstreamVisible={workstreamVisible}
      configJson={configJson}
      onConfigChange={onConfigChange}
    />
  );
}

function PairPilotSession({ tileId, workspace, isFocused, workstreamVisible, configJson, onConfigChange }: Omit<Props, "workstreamDir"> & { workspace: string }) {
  const backend = useBackend();
  const port = useMemo(() => backend.pairPilot(), [backend]);
  // Reviewing a PR (ADR 069), for good: no boards, and the review's own pane.
  const reviewing = useRef(readPairConfig(configJson).review !== undefined).current;
  const boardsPort = useMemo(() => (reviewing ? null : backend.pairBoards?.() ?? null), [backend, reviewing]);
  const reviewPort = useMemo(() => (reviewing ? backend.prReview?.() ?? null : null), [backend, reviewing]);
  // The Settings tab's settings are global (ADR 056): they win over the tile's own saved ones.
  // Follow file/scroll, the open pane, the marks and the player's speed stay the tile's.
  const initial = useRef<PairTileConfig>({ ...readPairConfig(configJson), ...(getPairDefaults() ?? {}) });
  const latestConfig = useRef(configJson);
  latestConfig.current = configJson;
  const onConfigChangeRef = useRef(onConfigChange);
  onConfigChangeRef.current = onConfigChange;
  const [voice, setVoice] = useState<string | null>(initial.current.voice ?? null);
  const [rate, setRate] = useState<number>(clampRate(initial.current.rate ?? DEFAULT_RATE));
  const [marks, setMarks] = useState<MarkMode>(readMarkMode(initial.current.marks));
  const [baseline, setBaseline] = useState<ChangeBaseline>(readBaseline(initial.current.baseline));
  const [pane, setPane] = useState<PaneId | null>(reviewing && initial.current.pane === undefined ? "review" : readPane(initial.current.pane));
  const [fontSize, setFontSize] = useState<number>(captionSize(initial.current.captionSize));
  const extras = useRef<{ voice: string | null; rate: number; captionSize: number; pane: PaneId | null; marks: MarkMode; baseline: ChangeBaseline }>({ voice, rate, captionSize: fontSize, pane, marks, baseline });

  /** Saves this tile's settings as everyone's (a no-op when nothing changed). */
  const publish = useCallback((cfg: PairTileConfig) => setPairDefaults(sanitizePairDefaults({ ...cfg, ...extras.current })), []);
  const persister = useMemo(
    () =>
      new ConfigPersister((cfg) => {
        const next = writePairConfig(latestConfig.current, { ...cfg, voice: extras.current.voice, rate: extras.current.rate, captionSize: extras.current.captionSize, pane: extras.current.pane, marks: extras.current.marks, baseline: extras.current.baseline });
        latestConfig.current = next;
        onConfigChangeRef.current?.(next);
      }, PERSIST_MS),
    [],
  );

  const [snapshot, setSnapshot] = useState<PairSnapshot | null>(null);
  // The native voice on macOS (ADR 054), else the WebView's.
  const nativePort = useMemo(() => backend.nativeSpeech?.() ?? null, [backend]);
  const engine: "native" | "webview" = nativePort ? "native" : "webview";
  const { controller, speaker, replaySpeaker, labSpeaker } = useMemo(() => {
    const deps = (channel: string) => (nativePort ? nativeSpeechDeps(channel, nativePort) : browserSpeechDeps(channel));
    const gate = new PauseGate();
    const speaker = new WebSpeaker({ ...deps(tileId), clock: realClock, gate, onCaption: () => {} });
    // Replayed sentences use their own channel: the live voice stays parked while rewound.
    const replaySpeaker = new WebSpeaker({ ...deps(`${tileId}#replay`), clock: realClock, gate: new PauseGate(), onCaption: () => {} });
    // The voice lab's own channel: comparing voices never touches the pairing's voice.
    const labSpeaker = new WebSpeaker({ ...deps(`${tileId}#lab`), clock: realClock, gate: new PauseGate(), onCaption: () => {} });
    for (const s of [speaker, replaySpeaker]) {
      s.setRate(rate);
      s.setVoice(voice);
    }
    const controller = new PairController({
      tileId,
      workspace,
      port,
      voice: speaker,
      replayVoice: replaySpeaker,
      gate,
      initial: initial.current,
      cliCommand: getAppSettings().copilotCommand,
      onChange: setSnapshot,
      ...(boardsPort ? { boards: boardsPort } : {}),
      ...(reviewPort ? { prReview: reviewPort } : {}),
      render: renderBoard,
      onPersist: (cfg, urgent) => {
        persister.save(cfg, urgent);
        publish(cfg);
      },
      trace: tracer(tileId),
    });
    return { controller, speaker, replaySpeaker, labSpeaker };
    // The controller lives as long as the tile; config echoes must not rebuild it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tileId, workspace, port, nativePort, boardsPort, reviewPort]);

  useEffect(() => {
    controller.connect();
    setSnapshot(controller.snapshot());
    // A switch back to a session tile is refused mid-turn (ADR 053), unless forced: then this stops the turn.
    const offActivity = pairActivity.register(tileId, () => controller.snapshot().turnActive, () => controller.stop());
    if (typeof window !== "undefined" && import.meta.env.VITE_E2E === "1") {
      const w = window as unknown as { __WS_PAIR_CONTROLLERS__?: Record<string, PairController> };
      (w.__WS_PAIR_CONTROLLERS__ ??= {})[tileId] = controller;
    }
    // No global settings yet: this tile's saved ones become them (migration from per-tile settings).
    if (getPairDefaults() === null) {
      const seed = sanitizePairDefaults(readPairConfig(latestConfig.current));
      if (Object.keys(seed).length > 0) setPairDefaults(seed);
    }
    // Another tile changed a setting: this one follows, live.
    const offDefaults = subscribePairDefaults((d) => {
      // The tile's own first (so the controller's persist below publishes them, not stale ones).
      const next = { ...extras.current };
      if (d.voice !== undefined && d.voice !== next.voice) {
        next.voice = d.voice;
        setVoice(d.voice);
        speaker.setVoice(d.voice);
        replaySpeaker.setVoice(d.voice);
      }
      if (d.rate !== undefined && clampRate(d.rate) !== next.rate) {
        next.rate = clampRate(d.rate);
        setRate(next.rate);
        speaker.setRate(next.rate);
        replaySpeaker.setRate(next.rate);
      }
      if (d.captionSize !== undefined && captionSize(d.captionSize) !== next.captionSize) {
        next.captionSize = captionSize(d.captionSize);
        setFontSize(next.captionSize);
      }
      extras.current = next;
      controller.applySettings(d);
    });
    return () => {
      offDefaults();
      offActivity();
      persister.flush();
      controller.dispose();
      speaker.cancel();
      replaySpeaker.cancel();
      labSpeaker.cancel();
    };
  }, [controller, speaker, replaySpeaker, labSpeaker, tileId, persister]);

  // The live clock on the player keeps moving while nothing else changes; a chapter card's ring, smoothly.
  const carding = snapshot?.view.stage != null;
  useEffect(() => {
    const t = setInterval(() => setSnapshot(controller.snapshot()), carding ? CARD_TICK_MS : 1000);
    return () => clearInterval(t);
  }, [controller, carding]);

  const [models, setModels] = useState<string[]>([]);
  const [modelsError, setModelsError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    port
      .listModels(getAppSettings().copilotCommand)
      .then((m) => live && setModels(m))
      .catch((e: unknown) => live && setModelsError(`Could not list models: ${e instanceof Error ? e.message : String(e)}`));
    return () => {
      live = false;
    };
  }, [port]);

  // Premium and Enhanced voices first (ADR 054); a voice is kept by its id.
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  useEffect(() => {
    let live = true;
    void speaker.loadVoices().then((v) => {
      if (!live) return;
      const options = v.map((x) => ({ id: x.voiceURI || x.name, name: x.name, lang: x.lang }));
      setVoices(options);
      const stored = extras.current.voice;
      // v1 stored the voice's name: it maps to that voice's id.
      const match = options.find((o) => o.id === stored) ?? options.find((o) => o.name === stored);
      const chosen = match?.id ?? options[0]?.id ?? null;
      if (chosen && chosen !== stored) {
        setVoice(chosen);
        speaker.setVoice(chosen);
        replaySpeaker.setVoice(chosen);
        extras.current = { ...extras.current, voice: chosen };
      }
    });
    return () => {
      live = false;
    };
  }, [speaker, replaySpeaker]);
  const [labPlaying, setLabPlaying] = useState<string | null>(null);
  const labRun = useRef<AbortController | null>(null);
  const playLab = useCallback(
    (voiceId: string, text: string, r: number) => {
      labRun.current?.abort();
      labSpeaker.cancel();
      const ac = new AbortController();
      labRun.current = ac;
      labSpeaker.setVoice(voiceId);
      labSpeaker.setRate(r);
      setLabPlaying(voiceId);
      void labSpeaker.loadVoices().then(() => labSpeaker.speak(text, ac.signal)).finally(() => {
        if (labRun.current === ac) setLabPlaying(null);
      });
    },
    [labSpeaker],
  );
  const stopLab = useCallback(() => {
    labRun.current?.abort();
    labRun.current = null;
    labSpeaker.cancel();
    setLabPlaying(null);
  }, [labSpeaker]);

  // ---- files and what the editor shows ----
  const [files, setFiles] = useState<string[]>([]);
  // Listed again when the workspace changes, and when the Files pane opens (ADR 061).
  const filesPaneOpen = pane === "files";
  useEffect(() => {
    let live = true;
    port.listFiles(workspace).then((f) => live && setFiles(f)).catch(() => {});
    return () => {
      live = false;
    };
  }, [port, workspace, snapshot?.filesVersion, filesPaneOpen]);
  // The Files pane (ADR 061): the folders opened (and, on the way to the shown file, closed) by hand, and its focus requests.
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const toggleDir = useCallback((path: string, open: boolean) => {
    const edit = (set: ReadonlySet<string>, add: boolean) => {
      const next = new Set(set);
      if (add) next.add(path);
      else next.delete(path);
      return next;
    };
    setExpandedDirs((s) => edit(s, open));
    setCollapsedDirs((s) => edit(s, !open));
  }, []);
  const [filesFocus, setFilesFocus] = useState(0);
  const filesFocusPending = useRef(false);
  const takeFilesFocus = useCallback(() => {
    const pending = filesFocusPending.current;
    filesFocusPending.current = false;
    return pending;
  }, []);

  // Mid-turn and playing, the workstream list shows this workstream's dot green (paused or driving: off).
  const playing = snapshot?.turnActive === true && !snapshot.paused;
  useEffect(() => {
    pairRunning.set(tileId, playing);
  }, [tileId, playing]);
  useEffect(() => () => pairRunning.set(tileId, false), [tileId]);

  // Follow file and Follow scroll live in the controller (persisted, and set from the CLI too).
  const follow = snapshot?.settings.followFile !== false;
  const followScroll = snapshot?.settings.followScroll !== false;
  const setFollow = useCallback((on: boolean) => controller.setFollowFile(on), [controller]);
  const [opened, setOpened] = useState<string[]>([]);
  // Recent files for the Files pane: opened by you, or worked on by the agent (newest first).
  const [recent, setRecent] = useState<string[]>([]);
  const chapterCount = snapshot?.playback.chapters.length ?? 0;
  const lastChapterFile = snapshot?.playback.chapters[chapterCount - 1]?.file ?? null;
  useEffect(() => {
    if (lastChapterFile) setRecent((r) => touchRecent(r, lastChapterFile));
  }, [chapterCount, lastChapterFile]);
  const [viewPath, setViewPath] = useState<string | null>(null);
  // A tab's disk read, keyed by workspace and path: a slower, superseded read never lands under another tab.
  const [disk, setDisk] = useState<Record<string, string>>({});
  const diskKey = useCallback((rel: string) => `${workspace}\u0000${rel}`, [workspace]);
  // Each path's latest read request: an older read never overwrites a newer read or a saved frame.
  const readSeq = useRef<Record<string, number>>({});
  const readDisk = useCallback(
    (rel: string) => {
      // A design board's content comes from the board store (ADR 062), never the disk.
      if (isBoardPath(rel)) return;
      const key = diskKey(rel);
      const seq = (readSeq.current[key] ?? 0) + 1;
      readSeq.current[key] = seq;
      const land = (content: string) => readSeq.current[key] === seq && setDisk((d) => ({ ...d, [key]: content }));
      port
        .readFile(workspace, `${workspace.replace(/\/+$/, "")}/${rel}`)
        .then((f) => land(f?.content ?? ""))
        .catch((e: unknown) => land(`Could not open ${rel}: ${e instanceof Error ? e.message : String(e)}`));
    },
    [diskKey, port, workspace],
  );
  // When the workspace changes (a save, a command), every opened tab is read again (review round 3 #5).
  const filesVersion = snapshot?.filesVersion ?? 0;
  const openedRef = useRef(opened);
  openedRef.current = opened;
  useEffect(() => {
    for (const rel of openedRef.current) readDisk(rel);
  }, [filesVersion, readDisk]);
  // A saved (or rolled back) agent file is what is on disk now: the cache takes it at once.
  const savedDoc = snapshot?.liveDoc && snapshot.liveDoc.caret === null ? snapshot.liveDoc : null;
  useEffect(() => {
    // A review's file is the player's: the worktree has the PR's own (ADR 069).
    if (!savedDoc || reviewing) return;
    const key = diskKey(savedDoc.path);
    readSeq.current[key] = (readSeq.current[key] ?? 0) + 1;
    setDisk((d) => (d[key] === savedDoc.content ? d : { ...d, [key]: savedDoc.content }));
  }, [savedDoc, diskKey, reviewing]);
  const agentDoc = snapshot?.view.doc ?? null;
  useEffect(() => {
    if (follow) setViewPath(null);
  }, [follow, agentDoc?.path]);
  // Take the wheel (ADR 055): while you drive the editor is yours.
  const wheelState = snapshot?.wheel.state ?? "agent";
  const driving = wheelState === "driving";
  const [driveError, setDriveError] = useState<string | null>(null);
  // Handed back: with Follow file on, the editor shows the agent's file again.
  const wasDriving = useRef(driving);
  useEffect(() => {
    if (wasDriving.current && !driving && follow) setViewPath(null);
    if (!driving) setDriveError(null);
    wasDriving.current = driving;
  }, [driving, follow]);
  const openFile = useCallback(
    (rel: string) => {
      setOpened((o) => (o.includes(rel) ? o : [...o, rel]));
      setRecent((r) => touchRecent(r, rel));
      if (rel === agentDoc?.path) {
        setViewPath(null);
        return;
      }
      // Driving, another file is opened for you to edit (yours is saved first); Follow file stays as it is.
      if (driving) void controller.driveFlush();
      else setFollow(false);
      // Already shown: keep it (and any selection in it) as it is.
      if (rel === viewPath) return;
      setViewPath(rel);
      readDisk(rel);
    },
    [agentDoc?.path, viewPath, readDisk, setFollow, driving, controller],
  );
  const shownPath = viewPath ?? agentDoc?.path ?? null;
  // A tab's file at the playhead: never today's version passed off as the past (review #4).
  const behind = snapshot?.playback.behind ?? false;
  const version = viewPath === null ? null : controller.versionAtPlayhead(viewPath);
  // A design board (ADR 062): its type at the playhead, the board listed under its name now, and its content.
  const shownIsBoard = isBoardPath(shownPath);
  const boardType = shownIsBoard ? controller.boardTypeAt(shownPath!) : undefined;
  const listedBoard = shownIsBoard ? snapshot?.boards.find((b) => sameBoardName(b.name, boardNameOf(shownPath)!)) : undefined;
  const boardLive = shownIsBoard && !behind ? controller.boardView(shownPath!) : null;
  const boardDraft = shownIsBoard ? snapshot?.boardDrafts[shownPath!] : undefined;
  const docBoard = snapshot?.docBoard ?? null;
  // The agent's own document of this board — never one it replaced under the same name.
  const agentOnBoard = shownIsBoard && !behind && agentDoc?.path === shownPath && (docBoard?.path !== shownPath || docBoard.id === undefined || docBoard.id === listedBoard?.id) && !boardDraft && (snapshot?.turnActive === true || !boardLive);
  const diskContent = viewPath !== null ? (isBoardPath(viewPath) ? controller.boardView(viewPath)?.content : disk[diskKey(viewPath)]) ?? "" : "";
  const boardStale = shownIsBoard && !behind && !agentOnBoard && !boardLive;
  const shownContent =
    shownIsBoard && !behind
      ? agentOnBoard
        ? agentDoc?.content ?? ""
        : boardLive?.content ?? ""
      : viewPath === null
        ? agentDoc?.content ?? ""
        : version?.state === "known"
          ? version.content
          : version?.state === "absent"
            ? ""
            : diskContent;
  const historical = viewPath === null || version?.state === "known";
  // Driving, the shown file is opened for you (once per drive) and shows your text.
  const requested = useRef(new Set<string>());
  useEffect(() => {
    if (!driving) {
      requested.current.clear();
      return;
    }
    if (shownPath === null || requested.current.has(shownPath)) return;
    requested.current.add(shownPath);
    controller.driveOpen(shownPath).catch((e: unknown) => setDriveError(e instanceof Error ? e.message : String(e)));
  }, [driving, shownPath, controller]);
  const driveFile = driving && shownPath !== null ? snapshot?.wheel.files[shownPath] ?? null : null;
  const editorContent = driveFile ? driveFile.content : shownContent;
  const historyNote =
    behind && viewPath !== null && version?.state === "absent"
      ? `${viewPath} did not exist at this moment.`
      : behind && viewPath !== null && version?.state === "unknown"
        ? `No earlier version of ${viewPath} is known: this is how it is now.`
        : null;

  // ---- layout ----
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => setWidth(entries[0]?.contentRect.width ?? 0));
    ro.observe(el);
    return () => ro.disconnect();
  }, [snapshot?.started]);
  const narrow = isNarrow(width);
  extras.current = { voice, rate, captionSize: fontSize, pane, marks, baseline };
  const [explorerPath, setExplorerPath] = useState<string | null>(null);

  // ---- the agent's change marks (ADR 054) ----
  // At the exact playhead, cached by the event it resolves to (review #7).
  const baselineMemo = useMemo(() => new BaselineMemo(), []);
  const position = snapshot?.playback.position ?? 0;
  const baseText = shownPath === null ? null : baselineMemo.get(controller.timeline, shownPath, position, baseline);
  // Shown while the agent types (throttled, against the live text) and exact once the file settles;
  // while you drive, as you type (ADR 055).
  const typing = (viewPath === null && agentDoc?.caret != null) || driveFile !== null;
  const liveMarks = useMemo(() => new LiveMarks(), []);
  const authorMemo = useMemo(() => new AuthorMemo(), []);
  const [, setMarksTick] = useState(0);
  const navEdits = shownPath === null ? [] : controller.timeline.navigatorEdits(shownPath, position);
  if (driveFile) navEdits.push({ before: driveFile.before ?? "", after: driveFile.content });
  const changes = authorMemo.get(liveMarks.update({ key: `${shownPath}\u0000${baseline}`, baseText, content: editorContent, typing, enabled: marks !== "off" && boardType !== "sketch" }), navEdits, editorContent);
  // The trailing edge: the last text typed is always marked, even if no frame follows it.
  useEffect(() => {
    const due = liveMarks.dueIn();
    if (due === null) return;
    const t = setTimeout(() => setMarksTick((n) => n + 1), due + 1);
    return () => clearTimeout(t);
  });
  // The line under the agent's caret, marked as being typed until the edit saves.
  const typingLine = typing && marks !== "off" && boardType !== "sketch" && agentDoc?.caret != null ? lineAt(agentDoc.content, agentDoc.caret) : null;
  const stat = useMemo(() => (changes === null ? null : statOf(changes)), [changes]);
  const changeNav = useRef<((dir: 1 | -1) => boolean) | null>(null);
  // Follow scroll: the editor scrolls with the agent only when on and playing; paused, nothing moves it.
  const paused = snapshot?.paused ?? false;
  const autoScroll = followScroll && !paused;
  const jumpToAgent = useRef<(() => void) | null>(null);
  // Scrolling by hand never turns Follow scroll off — only its toggle does; the agent's next move re-syncs the view.
  const goToChange = (dir: 1 | -1) => {
    changeNav.current?.(dir);
  };

  // ---- the ask box keeps focus while the tile is focused ----
  const askRef = useRef<HTMLTextAreaElement | null>(null);
  const [ask, setAsk] = useState("");
  useEffect(() => {
    if (isFocused && workstreamVisible !== false && snapshot?.started) askRef.current?.focus();
  }, [isFocused, workstreamVisible, snapshot?.started]);
  const refocus = (e: React.SyntheticEvent) => {
    // Driving, a click in the editor is for typing there.
    if (driving) return;
    const t = e.target as HTMLElement;
    if (t.closest("input, select, textarea, [data-pp-keep-focus]")) return;
    askRef.current?.focus();
  };

  // Take the wheel, take it now, or hand back with the note in the ask box (ADR 055).
  // The note is cleared only once the hand back went through; a failed save keeps the wheel, the draft and the note.
  const handBack = () => {
    const note = ask;
    void controller.handBack(note).then((ok) => {
      if (ok) setAsk((now) => (now === note ? "" : now));
    });
  };
  const toggleWheel = () => {
    if (wheelState === "agent") controller.takeWheel();
    else if (wheelState === "handing") controller.takeWheelNow();
    else handBack();
  };

  // The keyboard shortcuts: the defaults with the Shortcuts pane's overrides, global (saved with the Settings tab's).
  const [keyOverrides, setKeyOverrides] = useState(() => getPairDefaults()?.shortcuts);
  useEffect(() => subscribePairDefaults((d) => setKeyOverrides(d.shortcuts)), []);
  const keymap = useMemo(() => resolveKeymap(keyOverrides, IS_MAC), [keyOverrides]);
  const setKeymap = (next: Keymap) => {
    const overrides = overridesOf(next, IS_MAC);
    setKeyOverrides(overrides);
    setPairDefaults({ shortcuts: overrides });
  };
  const hint = (id: ShortcutId, text: string) => shortcutHint(text, id, keymap, IS_MAC);
  const focusEditor = useRef<(() => void) | null>(null);
  const findInEditor = useRef<(() => void) | null>(null);

  // Selections that go with the next message (ADR 052).
  const [chips, setChips] = useState<SelectionChip[]>([]);
  const chipSeq = useRef(0);
  /** A review: the text each selection was made in, to find its lines in the PR (ADR 069). */
  const chipSource = useRef(new Map<number, string>());
  const visibleLines = useRef<(() => { start: number; end: number } | null) | null>(null);
  const flushSelection = useRef<(() => EditorSelection | null) | null>(null);
  const toChip = (sel: EditorSelection): SelectionChip => ({ id: ++chipSeq.current, path: sel.path ?? "", startLine: sel.startLine, endLine: sel.endLine, text: sel.text, agoMs: sel.agoMs ?? 0, current: sel.current });
  // The Sketch board's canvas: its pending changes are handed over before a message or an export (ADR 062).
  const sketchHandle = useRef<SketchBoardHandle | null>(null);
  // What the Notes board's editor showed before an edit: a draft's base.
  const boardBase = useRef("");
  boardBase.current = editorContent;

  const [task, setTask] = useState(initial.current.task ?? "");
  if (!snapshot) return null;

  if (!snapshot.started) {
    return (
      <StartScreen
        workspace={workspace}
        models={models}
        model={snapshot.model || DEFAULT_PAIR_MODEL}
        modelsError={modelsError}
        task={task}
        onTask={setTask}
        onModel={(m) => controller.setModel(m)}
        onStart={() => {
          try {
            controller.start(task);
          } catch {
            /* an empty task keeps the start screen */
          }
        }}
      />
    );
  }

  const savePrefs = () => {
    const cfg = { ...readPairConfig(latestConfig.current), ...controllerConfig(snapshot), ...(controller.review ? { review: controller.review.config } : {}) };
    persister.save(cfg);
    publish(cfg);
  };
  const openPane = (next: PaneId | null) => {
    setPane(next);
    extras.current = { ...extras.current, pane: next };
    savePrefs();
  };
  const onFollowScroll = (on: boolean) => {
    controller.setFollowScroll(on);
    if (on) jumpToAgent.current?.();
  };
  const onMarks = (m: MarkMode) => {
    setMarks(m);
    extras.current = { ...extras.current, marks: m };
    savePrefs();
  };
  const onBaseline = (b: ChangeBaseline) => {
    setBaseline(b);
    extras.current = { ...extras.current, baseline: b };
    savePrefs();
  };
  /** ⌘P / Ctrl+P and Open file…: the Files pane, its search focused (ADR 061). */
  const openFilesPane = () => {
    filesFocusPending.current = true;
    if (pane !== "files") openPane("files");
    setFilesFocus((n) => n + 1);
  };
  const createFile = (path: string) => {
    const rel = normalizeRel(path);
    requested.current.add(rel);
    controller
      .driveOpen(rel, { create: true })
      .then(() => openFile(rel))
      .catch((e: unknown) => setDriveError(e instanceof Error ? e.message : String(e)));
  };
  const openExplorer = () => shownPath && !shownIsBoard && setExplorerPath(`${workspace.replace(/\/+$/, "")}/${shownPath}`);
  const nextOf = <T,>(list: ReadonlyArray<{ id: T }>, now: T): T => list[(list.findIndex((x) => x.id === now) + 1) % list.length]!.id;
  const runShortcut = (id: ShortcutId) => {
    switch (id) {
      case "wheel": return toggleWheel();
      case "playPause": return controller.playPause();
      case "slower": return controller.stepPlaySpeed(-1);
      case "faster": return controller.stepPlaySpeed(1);
      case "normalSpeed": return void controller.setPlaySpeed(1);
      case "restartEdit": return void controller.restartEdit();
      case "nextEdit": return void controller.nextEdit();
      case "live": return controller.goLive();
      case "prevChange": return goToChange(-1);
      case "nextChange": return goToChange(1);
      case "openFile": return openFilesPane();
      case "followFile": return setFollow(!follow);
      case "followScroll": return onFollowScroll(!followScroll);
      case "marks": return onMarks(nextOf(MARK_MODES, marks));
      case "baseline": return onBaseline(nextOf(BASELINES, baseline));
      case "mute": return controller.setMuted(!snapshot.settings.muted);
      case "paneChanges": return openPane(togglePane(pane, "changes"));
      case "paneChat": return openPane(togglePane(pane, "chat"));
      case "paneTools": return openPane(togglePane(pane, "tools"));
      case "paneSettings": return openPane(togglePane(pane, "settings"));
      case "paneShortcuts": return openPane(togglePane(pane, "shortcuts"));
      case "paneBoards": return reviewing ? undefined : openPane(togglePane(pane, "boards"));
      case "openExplorer": return void openExplorer();
      case "removeChip": return setChips((c) => c.slice(0, -1));
      case "focusAsk": return askRef.current?.focus();
      case "focusEditor": return focusEditor.current?.();
      case "find": return findInEditor.current?.();
    }
  };
  // Every action's key (the Shortcuts pane); they win over the ask box's word jumps and the app's tile navigation.
  const onKey = (e: React.KeyboardEvent) => {
    // The Shortcuts pane is recording a new key.
    if ((e.target as HTMLElement).closest?.("[data-pp-recording]")) return;
    // Esc in the editor (closing its find bar): the ask box gets its focus back, unless you drive.
    if (e.key === "Escape" && !driving && (e.target as HTMLElement).closest?.('[data-testid="pp-editor"]')) {
      setTimeout(() => askRef.current?.focus(), 0);
      return;
    }
    const hit = matchShortcut(e, keymap);
    if (hit === null) return;
    // Not the agent's turn at the wheel: the player's keys stay the editor's (word jumps).
    // Handing over, the speed keys still work: the agent's last step plays on.
    const speedKey = hit === "slower" || hit === "faster" || hit === "normalSpeed";
    if (wheelState !== "agent" && (hit === "none" || shortcutDef(hit).playback) && !(speedKey && wheelState === "handing")) return;
    e.preventDefault();
    e.stopPropagation();
    if (hit !== "none") runShortcut(hit);
  };
  // Boards are listed in the Boards pane, not as files (ADR 062).
  const fileEntries = fileListEntries([...files, ...snapshot.files, ...opened].filter((f) => !isBoardPath(f)), isBoardPath(snapshot.editing) ? null : snapshot.editing, snapshot.unfinished.filter((f) => !isBoardPath(f)));
  const shownMarker = fileEntries.find((f) => f.path === shownPath)?.marker ?? null;
  const chapter = snapshot.playback.chapter;
  const stage = snapshot.view.stage;
  // One card in the agent strip (user-requested): the question, the agent's sentence, my message, then Thinking —
  // my message rides on the Thinking card when both would show.
  const subtitle = snapshot.view.subtitle;
  const thinkingShown = !!snapshot.thinking && !stage && !(subtitle && subtitle.role !== "navigator");
  const youOnThinking = thinkingShown && subtitle?.role === "navigator";
  // The target's outline (and the camera) while an edit's card or narration shows, in the agent's file —
  // or the lines show_file points at (user-requested).
  const focus = snapshot.view.focus;
  const outline =
    stage && viewPath === null && stage.chapter.file === shownPath
      ? { startLine: stage.chapter.startLine, endLine: stage.chapter.endLine }
      : !stage && focus && focus.startLine !== null && viewPath === null && focus.path === shownPath
        ? { startLine: focus.startLine, endLine: focus.endLine ?? focus.startLine }
        : null;
  const review = snapshot.review;
  const reviewActions: ReviewActions = {
    onRetryLoad: () => void controller.review?.open(),
    onStart: () => controller.review?.startTour(),
    onResize: (size) => controller.review?.resizeTour(size),
    onResume: () => controller.review?.resumeTour(),
    onEndTour: () => void controller.review?.endTour(),
    onFindings: () => void controller.review?.startFindings(),
    onRunAgain: () => void controller.review?.startRun(),
    onCommand: (run) => controller.review?.answerCommand(run),
    onDecide: (id, decision, text) => controller.review?.decide(id, decision, text),
    onGoTo: openFile,
    onEdit: (id, text) => controller.review?.editComment(id, text),
    onApprove: (id, on) => controller.review?.approve(id, on),
    onRemove: (id) => controller.review?.removeComment(id),
    onPost: () => void controller.review?.postApproved(),
    onOpenUrl: (url) => void openUrl(url),
    onOpenPane: () => openPane("review"),
  };
  const noteChip = review && chips.length === 1 ? chips[0]! : null;
  const paneBody =
    pane === "review" && review ? (
      <ReviewPane r={review} a={reviewActions} />
    ) : pane === "changes" ? (
      <ChangesPane chapters={snapshot.playback.chapters} current={chapter?.index ?? null} onChapter={(i) => void controller.seekChapter(i)} />
    ) : pane === "files" ? (
      <FilesPane
        files={fileEntries}
        recent={recent}
        current={shownPath}
        expanded={expandedDirs}
        collapsed={collapsedDirs}
        onToggleDir={toggleDir}
        onOpen={openFile}
        onCreate={driving ? createFile : undefined}
        onEscape={() => askRef.current?.focus()}
        focusSignal={filesFocus}
        takeFocus={takeFilesFocus}
      />
    ) : pane === "boards" ? (
      <BoardsPane
        boards={snapshot.boards}
        current={shownIsBoard ? shownPath : null}
        onOpen={openFile}
        onCreate={async (name, type) => {
          const meta = await controller.createBoard(name, type);
          openFile(boardPath(meta.name));
        }}
        onRename={async (path, to) => {
          const meta = await controller.renameBoard(path, to);
          const next = boardPath(meta.name);
          setOpened((o) => o.map((x) => (x === path ? next : x)));
          if (viewPath === path) setViewPath(next);
        }}
        onDelete={async (path) => {
          await controller.deleteBoard(path);
          setOpened((o) => o.filter((x) => x !== path));
          if (viewPath === path) {
            setViewPath(null);
            setFollow(true);
          }
        }}
      />
    ) : pane === "chat" ? (
      <Transcript entries={snapshot.transcript} />
    ) : pane === "tools" ? (
      <ToolsPane runs={snapshot.terminal} calls={snapshot.toolCalls} />
    ) : pane === "shortcuts" ? (
      <ShortcutsPane keymap={keymap} mac={IS_MAC} onChange={setKeymap} />
    ) : pane === "settings" ? (
      <SettingsPane
        snapshot={snapshot}
        models={models}
        voices={voices}
        voice={voice}
        rate={rate}
        engine={engine}
        onSpeed={(sp) => controller.setSpeed(baseSpeed(sp))}
        onMute={(m) => controller.setMuted(m)}
        onVoice={(v) => {
          setVoice(v);
          speaker.setVoice(v);
          replaySpeaker.setVoice(v);
          extras.current = { ...extras.current, voice: v };
          savePrefs();
        }}
        onRate={(r) => {
          const c = clampRate(r);
          setRate(c);
          speaker.setRate(c);
          replaySpeaker.setRate(c);
          extras.current = { ...extras.current, rate: c };
          savePrefs();
        }}
        captionSize={fontSize}
        onCaptionSize={(px) => {
          const c = captionSize(px);
          setFontSize(c);
          extras.current = { ...extras.current, captionSize: c };
          savePrefs();
        }}
        onModel={(m) => controller.setModel(m)}
        onPauseMs={(ms) => controller.setPauseMs(ms)}
        onChangePauseMs={(ms) => controller.setChangePauseMs(ms)}
        onCommandTimeoutMs={(ms) => controller.setCommandTimeoutMs(ms)}
        onNarrateFirst={(on) => controller.setNarrateFirst(on)}
        onLabPlay={playLab}
        onLabStop={stopLab}
        labPlaying={labPlaying}
      />
    ) : null;
  return (
    <div ref={rootRef} data-testid="pp-tile" data-narrow={narrow ? "true" : "false"} onMouseUp={refocus} onKeyDownCapture={onKey} style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, position: "relative" }}>
      <FileHeader
        path={shownPath}
        chapter={chapter && chapter.file === shownPath ? chapter : null}
        total={snapshot.playback.chapters.length}
        marker={shownMarker}
        stat={stat}
        marks={marks}
        baseline={baseline}
        follow={follow}
        followScroll={followScroll}
        onFollowScroll={onFollowScroll}
        canOpenExplorer={shownPath !== null && !shownIsBoard}
        shortcut={keymap.openFile ? comboLabel(keymap.openFile, IS_MAC) : ""}
        hint={hint}
        onMarks={onMarks}
        onBaseline={onBaseline}
        onChange={goToChange}
        onFollow={setFollow}
        onOpenFiles={openFilesPane}
        onOpenExplorer={openExplorer}
        wheel={wheelState}
        noWheel={reviewing}
        wheelKey={keymap.wheel ? comboLabel(keymap.wheel, IS_MAC) : undefined}
        saveState={driving ? (snapshot.wheel.error ? "error" : snapshot.wheel.saving ? "saving" : snapshot.wheel.savedAt !== null ? "saved" : null) : null}
        onTakeWheel={() => controller.takeWheel()}
        onTakeNow={() => controller.takeWheelNow()}
        onHandBack={handBack}
      />
      <div style={{ flex: 1, display: "flex", minHeight: 0, position: "relative" }}>
        <div
          data-testid="pp-editor-area"
          data-driving={driving ? "true" : "false"}
          style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, position: "relative", boxShadow: driving ? `inset 0 0 0 2px ${NAVIGATOR_COLOR}` : undefined }}
        >
          {driving && (
            <div data-testid="pp-driving-banner" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "4px 10px", background: "#1f3532", color: NAVIGATOR_COLOR, fontSize: 12, flexShrink: 0 }}>
              <HandRaisedIcon style={{ width: 14, height: 14, flexShrink: 0 }} />
              <span>You&apos;re driving — the agent is waiting. Hand back when done.</span>
              {(driveError ?? snapshot.wheel.error) && (
                <span data-testid="pp-drive-error" style={{ color: "#f38ba8", marginLeft: "auto" }}>
                  {driveError ?? snapshot.wheel.error}
                </span>
              )}
              {snapshot.wheel.conflicts.map((path) => (
                <span key={path} style={{ display: "inline-flex", gap: 4, flexShrink: 0 }}>
                  <button data-testid="pp-drive-keep-mine" title={`Write your version of ${path} over the disk's`} onClick={() => void controller.driveResolve(path, "mine")} style={bannerBtn}>
                    Keep mine
                  </button>
                  <button data-testid="pp-drive-use-disk" title={`Take the disk's version of ${path} into the editor`} onClick={() => void controller.driveResolve(path, "disk")} style={bannerBtn}>
                    Use disk&apos;s
                  </button>
                </span>
              ))}
            </div>
          )}
          {shownIsBoard && boardType && (
            <BoardBar
              type={boardType}
              canExport={!behind && !driving && !!listedBoard}
              notice={snapshot.boardNotice ?? (boardDraft?.error ? `Not saved: ${boardDraft.error}` : null)}
              onExport={(format, folder) => {
                sketchHandle.current?.flushNow();
                return controller.exportBoard(shownPath!, format, folder);
              }}
            />
          )}
          {shownIsBoard && boardType === "sketch" && boardStale ? (
            <div data-testid="pp-board-opening" style={{ flex: 1, padding: 16, color: "#6c7086", fontSize: 12 }}>
              Opening {shownPath}…
            </div>
          ) : shownIsBoard && boardType === "sketch" ? (
            <SketchBoard
              path={shownPath!}
              {...(listedBoard && !behind ? { boardId: listedBoard.id } : {})}
              scene={editorContent || emptySceneJson()}
              // At live I can draw: my own edit (the agent idle), at the wheel, or — the agent working — drawing takes the wheel.
              editable={!behind && !boardStale && !!listedBoard && (driving ? driveFile !== null && !snapshot.wheel.finishing : true)}
              // Follow scroll: the view follows what the agent draws; show_board: it glides to what it points at.
              follow={!driving && snapshot.view.point?.path === shownPath ? (snapshot.view.point.ids ?? snapshot.view.point.region ?? null) : !driving && followScroll && agentDoc?.path === shownPath && agentDoc.focus?.length ? agentDoc.focus : null}
              outline={!driving && snapshot.view.point?.path === shownPath ? (snapshot.view.point.ids ?? snapshot.view.point.region ?? null) : null}
              fit={!driving && snapshot.view.point?.path === shownPath}
              onLocalChange={(edit) => void controller.boardEdit({ path: edit.path, content: edit.scene, base: edit.base, ...(edit.boardId ? { boardId: edit.boardId } : {}) })}
              onSelection={(path, elements) => {
                // A board's element selection is one chip (selecting more updates it); not at the wheel.
                if (driving || elements.length === 0) return;
                setChips((c) => [...c.filter((x) => !(x.elements && x.path === path)), { id: ++chipSeq.current, path, startLine: 0, endLine: 0, text: "", agoMs: behind ? snapshot.playback.behindMs : 0, elements }]);
              }}
              ref={sketchHandle}
            />
          ) : (
            <div data-testid={shownIsBoard ? "pp-notes" : undefined} {...(shownIsBoard ? { "data-pp-keep-focus": true } : {})} style={{ flex: 1, minHeight: 0, minWidth: 0, display: "flex" }}>
              <PairEditor
              path={shownPath}
              content={editorContent}
              // A Notes board is mine to edit with the agent idle (ADR 062); otherwise, as a file, at the wheel.
              editable={driveFile !== null ? !snapshot.wheel.finishing : shownIsBoard && !behind && wheelState === "agent" && !snapshot.turnActive && !boardStale && !!listedBoard}
              onEdit={(text) => {
                if (!shownPath) return;
                if (shownIsBoard) void controller.boardEdit({ path: shownPath, content: text, base: boardBase.current, ...(listedBoard ? { boardId: listedBoard.id } : {}) });
                else controller.driveEdit(shownPath, text);
              }}
              live={viewPath === null ? agentDoc : null}
              scope={`pair-pilot/${tileId}`}
              visibleLinesRef={visibleLines}
              selectionContext={() =>
                // Read as the selection is made: this file, and how far behind live (today's version: "now").
                shownPath === null || version?.state === "absent"
                  ? null
                  : { path: shownPath, agoMs: behind && historical ? snapshot.playback.behindMs : 0, current: behind && !historical }
              }
              flushSelectionRef={flushSelection}
              onSelect={(sel) => {
                // Driving, a selection is for editing, not context for the agent.
                if (driving) return;
                const chip = toChip(sel);
                if (reviewing) chipSource.current.set(chip.id, editorContent);
                setChips((c) => [...c, chip]);
              }}
              changes={changes}
              markMode={marks}
              typingLine={typingLine}
              outline={outline}
              changeNavRef={changeNav}
              autoScroll={autoScroll}
              jumpRef={jumpToAgent}
              focusRef={focusEditor}
              findRef={findInEditor}
              agentLines={viewPath === null && chapter && chapter.file === shownPath ? { startLine: chapter.startLine, endLine: Math.max(chapter.startLine, chapter.endLine) } : null}
              {...(shownIsBoard
                  ? {
                      language: "markdown",
                      onReadOnlyEdit: !behind && wheelState !== "driving" && snapshot.turnActive ? (edit: KeyEdit, sel: { from: number; to: number }) => controller.boardKeyTakeover({ path: shownPath!, sel, edit }) : undefined,
                    }
                  : {})}
              />
              {shownIsBoard && boardType === "notes" && <NotesPreview markdown={editorContent} />}
            </div>
          )}
          {historyNote && !driving && (
            <div data-testid="pp-history-note" style={{ position: "absolute", top: 6, left: 10, zIndex: 4, background: "#45302b", color: "#fab387", borderRadius: 9, padding: "2px 8px", fontSize: 11 }}>
              {historyNote}
            </div>
          )}
          {stage && !driving && <EditCard stage={stage} position={snapshot.playback.position} total={snapshot.playback.chapters.length} />}
        </div>
        {pane && paneBody && (
          <Pane id={pane} overlay={narrow}>
            {paneBody}
          </Pane>
        )}
        <Rail open={pane} onToggle={(id) => openPane(togglePane(pane, id))} review={reviewing} hint={(id, label) => (id === "review" ? label : hint(PANE_SHORTCUT[id], label))} />
      </div>
      {!driving && (
        <AgentStrip>
          {thinkingShown && <ThinkingCard thinking={snapshot.thinking!} you={youOnThinking ? subtitle!.text : null} fontSize={fontSize} />}
          <Subtitles
            subtitle={subtitle}
            hideCenter={youOnThinking}
            fontSize={fontSize}
            command={snapshot.view.command}
            tool={snapshot.view.tool}
            toolDetail={snapshot.playback.behind}
            onCommand={() => openPane("tools")}
          />
        </AgentStrip>
      )}
      <PlayerBar
        playback={snapshot.playback}
        paused={snapshot.paused}
        label={driving ? "You're driving" : wheelState === "handing" ? "Handing over after this step…" : playerStatus({ ...snapshot, behind: snapshot.playback.behind, speed: snapshot.playback.speed, pending: snapshot.playback.pending })}
        disabled={wheelState !== "agent"}
        speedEnabled={wheelState === "handing"}
        status={snapshot.stopping ? "stopping" : snapshot.paused ? "paused" : snapshot.status}
        onPlayPause={() => controller.playPause()}
        onSlower={() => controller.stepPlaySpeed(-1)}
        onFaster={() => controller.stepPlaySpeed(1)}
        onNormalSpeed={() => controller.setPlaySpeed(1)}
        onRestart={() => void controller.restartEdit()}
        onNextEdit={() => void controller.nextEdit()}
        onLive={() => controller.goLive()}
        onSeek={(t) => void controller.seek(t)}
      />
      {review && <ReviewBar r={review} turnActive={snapshot.turnActive} asking={snapshot.waitingQuestion !== null} paneOpen={pane === "review"} a={reviewActions} />}
      <AskBox
        ref={askRef}
        {...(noteChip
          ? {
              onSaveNote: (v: string) => {
                controller.review?.addNote({ path: noteChip.path, displayed: chipSource.current.get(noteChip.id) ?? shownContent, startLine: noteChip.startLine, endLine: noteChip.endLine, text: v });
                chipSource.current.clear();
                setChips([]);
                setAsk("");
                // The box held the player while you wrote.
                controller.askInput("");
              },
            }
          : {})}
        value={ask}
        waiting={snapshot.waitingQuestion !== null}
        mode={driving ? "note" : "ask"}
        chips={chips.map((c) => ({ id: c.id, label: chipLabel(c) }))}
        onRemoveChip={(id) => setChips((c) => c.filter((x) => x.id !== id))}
        onChange={(v) => {
          setAsk(v);
          if (!driving) controller.askInput(v);
        }}
        onSubmit={(v) => {
          if (driving) {
            handBack();
            return;
          }
          if (!v.trim()) return;
          const lines = visibleLines.current?.();
          const viewing = shownPath && lines && version?.state !== "absent" ? { path: shownPath, content: shownContent, startLine: lines.start, endLine: lines.end, current: !historical } : undefined;
          // A selection still settling goes with this message, not the next.
          const settling = flushSelection.current?.();
          const selections = settling ? [...chips, toChip(settling)] : chips;
          setChips([]);
          setAsk("");
          // My board edits go first (ADR 062): what I just drew or typed is saved before the agent hears me.
          sketchHandle.current?.flushNow();
          if (controller.boardSavesPending()) void controller.flushBoardSaves().then(() => controller.submit(v, { selections, viewing }));
          else controller.submit(v, { selections, viewing });
        }}
      />
      {explorerPath && (
        <div data-testid="pp-explorer-overlay" data-pp-keep-focus style={{ position: "absolute", inset: 0, background: "#1e1e2e", zIndex: 10, display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", padding: "4px 8px", borderBottom: "1px solid #313244", fontSize: 11, color: "#a6adc8", alignItems: "center" }}>
            Repo Explorer
            <button data-testid="pp-explorer-close" onClick={() => setExplorerPath(null)} style={{ marginLeft: "auto", background: "transparent", border: "none", color: "#a6adc8", cursor: "pointer" }} aria-label="Back to Pair Pilot">
              <XMarkIcon style={{ width: 14, height: 14 }} />
            </button>
          </div>
          <div style={{ flex: 1, minHeight: 0 }}>
            <RepoExplorerTile
              tileId={`pair-pilot-explorer-${tileId}`}
              isFocused={false}
              rootDir={workspace}
              workstreamVisible={workstreamVisible}
              configJson={JSON.stringify({ viewState: { activeTab: "files", filePath: explorerPath } })}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function controllerConfig(s: PairSnapshot): PairTileConfig {
  return {
    model: s.model,
    sessionId: s.sessionId,
    task: s.task,
    transcript: s.transcript,
    speed: s.settings.speed,
    muted: s.settings.muted,
    switchedIn: s.switchedIn,
    pauseMs: s.settings.pauseMs,
    changePauseMs: s.settings.changePauseMs,
    commandTimeoutMs: s.settings.commandTimeoutMs,
    narrateFirst: s.settings.narrateFirst,
    playSpeed: s.playback.speed,
  };
}

/** In E2E, every UI event is recorded so specs can assert on ordering. */
function tracer(tileId: string) {
  if (typeof window === "undefined" || import.meta.env.VITE_E2E !== "1") return undefined;
  const w = window as unknown as { __WS_PAIR_EVENTS__?: Array<Record<string, unknown>> };
  return (event: { type: string }) => {
    (w.__WS_PAIR_EVENTS__ ??= []).push({ tileId, at: Date.now(), ...event });
  };
}
