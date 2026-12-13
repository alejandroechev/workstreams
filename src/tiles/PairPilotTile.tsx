/**
 * The Pair Pilot tile (ADR 051, ADR 052): a Copilot agent drives — typing
 * code at human pace and explaining it aloud — while you navigate from the
 * ask box, follow the present through subtitles and a DVR-style player, and
 * open Chat, Tools and Settings from the right rail.
 * The controller (domain) runs the tools here in the tile; the engine is the
 * backend's {@link PairPilotPort} (native SDK, or the fake pair agent).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { XMarkIcon } from "@heroicons/react/24/outline";
import { useBackend } from "../backend/context";
import { PairController, type PairSnapshot } from "../domain/pair-pilot/controller";
import { PauseGate, realClock } from "../domain/pair-pilot/pacing";
import { WebSpeaker, browserSpeechDeps, clampRate, DEFAULT_RATE } from "../domain/pair-pilot/speech";
import { DEFAULT_PAIR_MODEL, type PairTileConfig } from "../domain/pair-pilot/types";
import { baseSpeed, fileListEntries, isNarrow, playerKey, playerStatus, readPane, togglePane, type PaneId } from "../domain/pair-pilot/view";
import { ConfigPersister } from "../domain/pair-pilot/persist";
import { chipLabel, type SelectionChip } from "../domain/pair-pilot/context";
import { getAppSettings } from "../domain/app-settings";
import { pairActivity } from "../domain/session-switch";
import { AskBox, type EditorSelection, FileTabs, Pane, PairEditor, Rail, SettingsPane, StartScreen, ToolsPane, Transcript } from "./pair-pilot/PairPanels";
import { BehindChip, PlayerBar, Subtitles } from "./pair-pilot/Player";
import RepoExplorerTile from "./RepoExplorerTile";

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
  const initial = useRef(readPairConfig(configJson));
  const latestConfig = useRef(configJson);
  latestConfig.current = configJson;
  const onConfigChangeRef = useRef(onConfigChange);
  onConfigChangeRef.current = onConfigChange;
  const [voice, setVoice] = useState<string | null>(initial.current.voice ?? null);
  const [rate, setRate] = useState<number>(clampRate(initial.current.rate ?? DEFAULT_RATE));
  const extras = useRef<{ voice: string | null; rate: number; pane: PaneId | null }>({ voice, rate, pane: readPane(initial.current.pane) });

  const persister = useMemo(
    () =>
      new ConfigPersister((cfg) => {
        const next = writePairConfig(latestConfig.current, { ...cfg, voice: extras.current.voice, rate: extras.current.rate, pane: extras.current.pane });
        latestConfig.current = next;
        onConfigChangeRef.current?.(next);
      }, PERSIST_MS),
    [],
  );

  const [snapshot, setSnapshot] = useState<PairSnapshot | null>(null);
  const { controller, speaker, replaySpeaker } = useMemo(() => {
    const gate = new PauseGate();
    const speaker = new WebSpeaker({ ...browserSpeechDeps(tileId), clock: realClock, gate, onCaption: () => {} });
    // Replayed sentences use their own channel: the live voice stays parked while rewound.
    const replaySpeaker = new WebSpeaker({ ...browserSpeechDeps(`${tileId}#replay`), clock: realClock, gate: new PauseGate(), onCaption: () => {} });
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
      onPersist: (cfg, urgent) => persister.save(cfg, urgent),
      trace: tracer(tileId),
    });
    return { controller, speaker, replaySpeaker };
    // The controller lives as long as the tile; config echoes must not rebuild it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tileId, workspace, port]);

  useEffect(() => {
    controller.connect();
    setSnapshot(controller.snapshot());
    // A switch back to a session tile is refused mid-turn (ADR 053).
    const offActivity = pairActivity.register(tileId, () => controller.snapshot().turnActive);
    if (typeof window !== "undefined" && import.meta.env.VITE_E2E === "1") {
      const w = window as unknown as { __WS_PAIR_CONTROLLERS__?: Record<string, PairController> };
      (w.__WS_PAIR_CONTROLLERS__ ??= {})[tileId] = controller;
    }
    return () => {
      offActivity();
      persister.flush();
      controller.dispose();
      speaker.cancel();
      replaySpeaker.cancel();
    };
  }, [controller, speaker, replaySpeaker, tileId, persister]);

  // The live clock on the player keeps moving while nothing else changes.
  useEffect(() => {
    const t = setInterval(() => setSnapshot(controller.snapshot()), 1000);
    return () => clearInterval(t);
  }, [controller]);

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

  const [voices, setVoices] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void speaker.loadVoices().then((v) => {
      if (!live) return;
      const names = v.map((x) => x.name);
      setVoices(names);
      if (!extras.current.voice && names[0]) {
        setVoice(names[0]);
        speaker.setVoice(names[0]);
        replaySpeaker.setVoice(names[0]);
        extras.current = { ...extras.current, voice: names[0] };
      }
    });
    return () => {
      live = false;
    };
  }, [speaker, replaySpeaker]);

  // ---- files and what the editor shows ----
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    port.listFiles(workspace).then((f) => live && setFiles(f)).catch(() => {});
    return () => {
      live = false;
    };
  }, [port, workspace, snapshot?.filesVersion]);

  const [follow, setFollow] = useState(true);
  const [opened, setOpened] = useState<string[]>([]);
  const [viewPath, setViewPath] = useState<string | null>(null);
  // A tab's disk read, keyed by workspace and path: a slower, superseded read never lands under another tab.
  const [disk, setDisk] = useState<Record<string, string>>({});
  const diskKey = useCallback((rel: string) => `${workspace}\u0000${rel}`, [workspace]);
  // Each path's latest read request: an older read never overwrites a newer read or a saved frame.
  const readSeq = useRef<Record<string, number>>({});
  const readDisk = useCallback(
    (rel: string) => {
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
    if (!savedDoc) return;
    const key = diskKey(savedDoc.path);
    readSeq.current[key] = (readSeq.current[key] ?? 0) + 1;
    setDisk((d) => (d[key] === savedDoc.content ? d : { ...d, [key]: savedDoc.content }));
  }, [savedDoc, diskKey]);
  const agentDoc = snapshot?.view.doc ?? null;
  useEffect(() => {
    if (follow) setViewPath(null);
  }, [follow, agentDoc?.path]);
  const openFile = useCallback(
    (rel: string) => {
      setOpened((o) => (o.includes(rel) ? o : [...o, rel]));
      if (rel === agentDoc?.path) {
        setViewPath(null);
        return;
      }
      setFollow(false);
      // Already shown: keep it (and any selection in it) as it is.
      if (rel === viewPath) return;
      setViewPath(rel);
      readDisk(rel);
    },
    [agentDoc?.path, viewPath, readDisk],
  );
  const shownPath = viewPath ?? agentDoc?.path ?? null;
  // A tab's file at the playhead: never today's version passed off as the past (review #4).
  const behind = snapshot?.playback.behind ?? false;
  const version = viewPath === null ? null : controller.versionAtPlayhead(viewPath);
  const diskContent = viewPath !== null ? disk[diskKey(viewPath)] ?? "" : "";
  const shownContent = viewPath === null ? agentDoc?.content ?? "" : version?.state === "known" ? version.content : version?.state === "absent" ? "" : diskContent;
  const historical = viewPath === null || version?.state === "known";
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
  const [pane, setPane] = useState<PaneId | null>(readPane(initial.current.pane));
  extras.current = { voice, rate, pane };
  const [explorerPath, setExplorerPath] = useState<string | null>(null);
  // The subtitles' height: the editor keeps the agent's caret above it.
  const subtitlesRef = useRef<HTMLDivElement | null>(null);
  const [subtitleHeight, setSubtitleHeight] = useState(0);
  useEffect(() => {
    const el = subtitlesRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => setSubtitleHeight(Math.ceil((entries[0]?.contentRect.height ?? 0) + 14)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [snapshot?.started]);

  // ---- the ask box keeps focus while the tile is focused ----
  const askRef = useRef<HTMLInputElement | null>(null);
  const [ask, setAsk] = useState("");
  useEffect(() => {
    if (isFocused && workstreamVisible !== false && snapshot?.started) askRef.current?.focus();
  }, [isFocused, workstreamVisible, snapshot?.started]);
  const refocus = (e: React.SyntheticEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest("input, select, textarea, [data-pp-keep-focus]")) return;
    askRef.current?.focus();
  };

  // The player's keys win over the ask box's word jumps (and the app's tile navigation) while the tile is focused.
  const onPlayerKey = (e: React.KeyboardEvent) => {
    const action = playerKey(e);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action.kind === "step") controller.step(action.dir);
    else if (action.kind === "speed") controller.cycleSpeed(action.dir);
    else if (action.kind === "playPause") controller.playPause();
    else if (action.kind === "live") controller.goLive();
  };

  // Selections that go with the next message (ADR 052).
  const [chips, setChips] = useState<SelectionChip[]>([]);
  const chipSeq = useRef(0);
  const visibleLines = useRef<(() => { start: number; end: number } | null) | null>(null);
  const flushSelection = useRef<(() => EditorSelection | null) | null>(null);
  const toChip = (sel: EditorSelection): SelectionChip => ({ id: ++chipSeq.current, path: sel.path ?? "", startLine: sel.startLine, endLine: sel.endLine, text: sel.text, agoMs: sel.agoMs ?? 0, current: sel.current });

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

  const savePrefs = () => persister.save({ ...readPairConfig(latestConfig.current), ...controllerConfig(snapshot) });
  const openPane = (next: PaneId | null) => {
    setPane(next);
    extras.current = { ...extras.current, pane: next };
    savePrefs();
  };
  const tabs = fileListEntries([...snapshot.files, ...opened], snapshot.editing, snapshot.unfinished);
  const paneBody =
    pane === "chat" ? (
      <Transcript entries={snapshot.transcript} />
    ) : pane === "tools" ? (
      <ToolsPane runs={snapshot.terminal} calls={snapshot.toolCalls} />
    ) : pane === "settings" ? (
      <SettingsPane
        snapshot={snapshot}
        models={models}
        voices={voices}
        voice={voice}
        rate={rate}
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
        onModel={(m) => controller.setModel(m)}
      />
    ) : null;
  return (
    <div ref={rootRef} data-testid="pp-tile" data-narrow={narrow ? "true" : "false"} onMouseUp={refocus} onKeyDownCapture={onPlayerKey} style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, position: "relative" }}>
      <FileTabs
        tabs={tabs}
        shown={shownPath}
        follow={follow}
        files={files}
        canOpenExplorer={shownPath !== null}
        onOpen={openFile}
        onFollow={setFollow}
        onOpenExplorer={() => shownPath && setExplorerPath(`${workspace.replace(/\/+$/, "")}/${shownPath}`)}
      />
      <div style={{ flex: 1, display: "flex", minHeight: 0, position: "relative" }}>
        <div data-testid="pp-editor-area" style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, position: "relative" }}>
          <PairEditor
            path={shownPath}
            content={shownContent}
            live={viewPath === null ? agentDoc : null}
            scope={`pair-pilot/${tileId}`}
            obscuredBottom={subtitleHeight}
            visibleLinesRef={visibleLines}
            selectionContext={() =>
              // Read as the selection is made: this file, and how far behind live (today's version: "now").
              shownPath === null || version?.state === "absent"
                ? null
                : { path: shownPath, agoMs: behind && historical ? snapshot.playback.behindMs : 0, current: behind && !historical }
            }
            flushSelectionRef={flushSelection}
            onSelect={(sel) => setChips((c) => [...c, toChip(sel)])}
          />
          {historyNote && (
            <div data-testid="pp-history-note" style={{ position: "absolute", top: 6, left: 10, zIndex: 4, background: "#45302b", color: "#fab387", borderRadius: 9, padding: "2px 8px", fontSize: 11 }}>
              {historyNote}
            </div>
          )}
          {snapshot.playback.behind && <BehindChip behindMs={snapshot.playback.behindMs} onLive={() => controller.goLive()} />}
          <Subtitles ref={subtitlesRef} subtitle={snapshot.view.subtitle} command={snapshot.view.command} onCommand={() => openPane("tools")} />
        </div>
        {pane && paneBody && (
          <Pane id={pane} overlay={narrow}>
            {paneBody}
          </Pane>
        )}
        <Rail
          open={pane}
          onToggle={(id) => openPane(togglePane(pane, id))}
        />
      </div>
      <PlayerBar
        playback={snapshot.playback}
        paused={snapshot.paused}
        label={playerStatus({ ...snapshot, behind: snapshot.playback.behind, speed: snapshot.playback.speed, direction: snapshot.playback.direction, pending: snapshot.playback.pending })}
        status={snapshot.stopping ? "stopping" : snapshot.paused ? "paused" : snapshot.status}
        onRewind={() => controller.cycleSpeed(-1)}
        onStepBack={() => controller.step(-1)}
        onPlayPause={() => controller.playPause()}
        onStepForward={() => controller.step(1)}
        onForward={() => controller.cycleSpeed(1)}
        onSeek={(t) => controller.seek(t)}
      />
      <AskBox
        ref={askRef}
        value={ask}
        waiting={snapshot.waitingQuestion !== null}
        chips={chips.map((c) => ({ id: c.id, label: chipLabel(c) }))}
        onRemoveChip={(id) => setChips((c) => c.filter((x) => x.id !== id))}
        onChange={(v) => {
          setAsk(v);
          controller.askInput(v);
        }}
        onSubmit={(v) => {
          if (!v.trim()) return;
          const lines = visibleLines.current?.();
          const viewing = shownPath && lines && version?.state !== "absent" ? { path: shownPath, content: shownContent, startLine: lines.start, endLine: lines.end, current: !historical } : undefined;
          // A selection still settling goes with this message, not the next.
          const settling = flushSelection.current?.();
          controller.submit(v, { selections: settling ? [...chips, toChip(settling)] : chips, viewing });
          setChips([]);
          setAsk("");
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
  return { model: s.model, sessionId: s.sessionId, task: s.task, transcript: s.transcript, speed: s.settings.speed, muted: s.settings.muted, switchedIn: s.switchedIn };
}

/** In E2E, every UI event is recorded so specs can assert on ordering. */
function tracer(tileId: string) {
  if (typeof window === "undefined" || import.meta.env.VITE_E2E !== "1") return undefined;
  const w = window as unknown as { __WS_PAIR_EVENTS__?: Array<Record<string, unknown>> };
  return (event: { type: string }) => {
    (w.__WS_PAIR_EVENTS__ ??= []).push({ tileId, at: Date.now(), ...event });
  };
}
