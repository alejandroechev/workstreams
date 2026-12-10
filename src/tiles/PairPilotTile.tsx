/**
 * The Pair Pilot tile (ADR 051): a Copilot agent drives — typing code at
 * human pace and explaining it aloud — while you navigate from the ask box.
 * The controller (domain) runs the tools here in the tile; the engine is the
 * backend's {@link PairPilotPort} (native SDK, or the fake pair agent).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { XMarkIcon } from "@heroicons/react/24/outline";
import { useBackend } from "../backend/context";
import { PairController, type PairSnapshot } from "../domain/pair-pilot/controller";
import { PauseGate, realClock, DEFAULT_SPEED } from "../domain/pair-pilot/pacing";
import { WebSpeaker, browserSpeechDeps, clampRate, DEFAULT_RATE } from "../domain/pair-pilot/speech";
import { DEFAULT_PAIR_MODEL, type PairTileConfig } from "../domain/pair-pilot/types";
import { isNarrow } from "../domain/pair-pilot/view";
import { getAppSettings } from "../domain/app-settings";
import { AskBox, FileList, PairEditor, StartScreen, TerminalPanel, TopBar, Transcript } from "./pair-pilot/PairPanels";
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
  const [caption, setCaption] = useState<string | null>(null);
  const [voice, setVoice] = useState<string | null>(initial.current.voice ?? null);
  const [rate, setRate] = useState<number>(clampRate(initial.current.rate ?? DEFAULT_RATE));
  const extras = useRef({ voice, rate });
  extras.current = { voice, rate };

  const pending = useRef<{ timer: ReturnType<typeof setTimeout> | null; cfg: PairTileConfig | null }>({ timer: null, cfg: null });
  const flush = useCallback(() => {
    const p = pending.current;
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    if (!p.cfg) return;
    const next = writePairConfig(latestConfig.current, { ...p.cfg, voice: extras.current.voice, rate: extras.current.rate });
    p.cfg = null;
    latestConfig.current = next;
    onConfigChangeRef.current?.(next);
  }, []);
  const persist = useCallback(
    (cfg: PairTileConfig) => {
      pending.current.cfg = cfg;
      if (!pending.current.timer) pending.current.timer = setTimeout(flush, PERSIST_MS);
    },
    [flush],
  );

  const [snapshot, setSnapshot] = useState<PairSnapshot | null>(null);
  const { controller, speaker } = useMemo(() => {
    const gate = new PauseGate();
    const speaker = new WebSpeaker({ ...browserSpeechDeps(tileId), clock: realClock, gate, onCaption: setCaption });
    speaker.setRate(rate);
    speaker.setVoice(voice);
    const controller = new PairController({
      tileId,
      workspace,
      port,
      voice: speaker,
      gate,
      initial: { speed: DEFAULT_SPEED, ...initial.current },
      cliCommand: getAppSettings().copilotCommand,
      onChange: setSnapshot,
      onPersist: persist,
      trace: tracer(tileId),
    });
    return { controller, speaker };
    // The controller lives as long as the tile; config echoes must not rebuild it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tileId, workspace, port]);

  useEffect(() => {
    controller.connect();
    setSnapshot(controller.snapshot());
    if (typeof window !== "undefined" && import.meta.env.VITE_E2E === "1") {
      const w = window as unknown as { __WS_PAIR_CONTROLLERS__?: Record<string, PairController> };
      (w.__WS_PAIR_CONTROLLERS__ ??= {})[tileId] = controller;
    }
    return () => {
      flush();
      controller.dispose();
      speaker.cancel();
    };
  }, [controller, speaker, tileId, flush]);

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
      }
    });
    return () => {
      live = false;
    };
  }, [speaker]);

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
  const [viewPath, setViewPath] = useState<string | null>(null);
  const [viewContent, setViewContent] = useState("");
  const live = snapshot?.liveDoc ?? null;
  useEffect(() => {
    if (follow) setViewPath(null);
  }, [follow, live?.path]);
  const openFile = useCallback(
    (rel: string) => {
      if (rel === live?.path) {
        setViewPath(null);
        return;
      }
      setFollow(false);
      setViewPath(rel);
      setViewContent("");
      void port.readFile(workspace, `${workspace.replace(/\/+$/, "")}/${rel}`).then((c) => setViewContent(c ?? ""));
    },
    [live?.path, port, workspace],
  );
  const shownPath = viewPath ?? live?.path ?? null;
  const shownContent = viewPath === null ? live?.content ?? "" : viewContent;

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
  const [drawer, setDrawer] = useState(false);
  const [explorerPath, setExplorerPath] = useState<string | null>(null);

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

  const transcript = <Transcript entries={snapshot.transcript} caption={caption} />;
  return (
    <div ref={rootRef} data-testid="pp-tile" data-narrow={narrow ? "true" : "false"} onMouseUp={refocus} style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, position: "relative" }}>
      <TopBar
        snapshot={snapshot}
        models={models}
        voices={voices}
        voice={voice}
        rate={rate}
        narrow={narrow}
        canOpenExplorer={shownPath !== null}
        onSpeed={(s) => controller.setSpeed(s)}
        onInstant={(on) => controller.setSpeed(on ? 0 : DEFAULT_SPEED)}
        onPauseResume={() => (snapshot.paused ? controller.resume() : controller.pause())}
        onStop={() => controller.stop()}
        onMute={(m) => controller.setMuted(m)}
        onVoice={(v) => {
          setVoice(v);
          speaker.setVoice(v);
          persist({ ...readPairConfig(latestConfig.current), ...controllerConfig(snapshot) });
        }}
        onRate={(r) => {
          const c = clampRate(r);
          setRate(c);
          speaker.setRate(c);
          persist({ ...readPairConfig(latestConfig.current), ...controllerConfig(snapshot) });
        }}
        onModel={(m) => controller.setModel(m)}
        onOpenExplorer={() => shownPath && setExplorerPath(`${workspace.replace(/\/+$/, "")}/${shownPath}`)}
        onToggleTranscript={() => setDrawer((d) => !d)}
      />
      <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
        <FileList files={files} editing={snapshot.editing} unfinished={snapshot.unfinished} shown={shownPath} follow={follow} onOpen={openFile} onFollow={setFollow} />
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          <PairEditor path={shownPath} content={shownContent} live={viewPath === null ? live : null} />
          <TerminalPanel runs={snapshot.terminal} />
        </div>
        {!narrow && <div style={{ width: 300, borderLeft: "1px solid #313244", minHeight: 0, flexShrink: 0 }}>{transcript}</div>}
      </div>
      <AskBox
        ref={askRef}
        value={ask}
        waiting={snapshot.waitingQuestion}
        onChange={(v) => {
          setAsk(v);
          controller.askInput(v);
        }}
        onSubmit={(v) => {
          if (!v.trim()) return;
          controller.submit(v);
          setAsk("");
        }}
      />
      {narrow && drawer && (
        <div data-testid="pp-transcript-drawer" style={{ position: "absolute", top: 30, right: 0, bottom: 44, width: "min(320px, 90%)", background: "#1e1e2e", borderLeft: "1px solid #45475a", zIndex: 5, display: "flex", flexDirection: "column" }}>
          <button data-testid="pp-transcript-close" onClick={() => setDrawer(false)} style={{ alignSelf: "flex-end", background: "transparent", border: "none", color: "#a6adc8", cursor: "pointer" }} aria-label="Close transcript">
            <XMarkIcon style={{ width: 14, height: 14 }} />
          </button>
          <div style={{ flex: 1, minHeight: 0 }}>{transcript}</div>
        </div>
      )}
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
  return { model: s.model, sessionId: s.sessionId, task: s.task, transcript: s.transcript, speed: s.settings.speed, muted: s.settings.muted };
}

/** In E2E, every UI event is recorded so specs can assert on ordering. */
function tracer(tileId: string) {
  if (typeof window === "undefined" || import.meta.env.VITE_E2E !== "1") return undefined;
  const w = window as unknown as { __WS_PAIR_EVENTS__?: Array<Record<string, unknown>> };
  return (event: { type: string }) => {
    (w.__WS_PAIR_EVENTS__ ??= []).push({ tileId, at: Date.now(), ...event });
  };
}
