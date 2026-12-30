# System Architecture — Workstreams

```mermaid
graph TB
    subgraph Tauri["Tauri v2 Desktop App"]
        subgraph Frontend["React Frontend (WebView2)"]
            App["App.tsx<br/>Root shell"]
            Sidebar["WorkstreamSidebar<br/>List/create/switch<br/>loaded set restored at startup (ADR 029)<br/>tiles mount lazily on first visit"]
            PrInboxUI["Inbox (ADR 030, 031, 038)<br/>one unread badge; repos watched by PR reviews threads (Open thread)<br/>PR events grouped per PR<br/>pipeline runs grouped per pipeline (ADO pipeline watch threads)<br/>read/unread + open ADO<br/>Stop tracking → a mute in the repo's thread (ADR 036)<br/>agent messages grouped per workstream (ADR 041)<br/>failure reports + triage entries,<br/>Fix in a new workstream / Open thread (ADR 067), Mute all (ADR 045)<br/>local snapshot refresh every 5s"]
            TileGrid["TileGrid<br/>Adaptive tiling layout"]
            Terminal["TerminalTile<br/>xterm.js + FitAddon + SerializeAddon"]
            RepoExplorer["RepoExplorerTile<br/>Files / Diff / Log / Hooks / Search<br/>opens files other tiles ask for (explorer-nav, ADR 066)"]
            SessionMeta["SessionMetaTile<br/>Session + file detail"]
            PlanTile["PlanTile (ADR 034, 050)<br/>session features: overview / acceptance / graph<br/>Graph: lazy React Flow + dagre, live, todo drawer<br/>Grill tab: Answer mode (default) + Edit/Preview/Slides<br/>reads a session's grill, spec, acceptance tests and plan"]
            AcceptanceReview["AcceptanceReviewView (ADR 037)<br/>domain/acceptance: parse + one-line mark writers<br/>storyboards from acceptance-assets/ (sandboxed)<br/>validation screenshots read-only; no writes once approved"]
            GrillAnswer["GrillAnswerView (ADR 034)<br/>domain/grill: parse + one-slot writers<br/>CAS write + 2s poll; sandboxed srcdoc prototypes<br/>assets only from grill-assets/"]
            DiagramTile["DiagramTile (ADR 043)<br/>Excalidraw boards, lazy-loaded<br/>Mermaid import + software palette<br/>Save to file / export / copy<br/>draws queued agent additions<br/>Prompt image: dialog, placeholders, swap-in (ADR 048)"]
            PairPilotTile["PairPilotTile (ADR 051, ADR 052, ADR 054)<br/>start screen + model picker; file header (edit n of m, change marks' mode +<br/>baseline, Follow, Open file… Cmd+P → Files pane, ADR 061); read-only Monaco with the agent's caret,<br/>subtitles, chapter cards, change marks + inline diff, thinking card; Take the wheel<br/>(ADR 055: editable Monaco while the navigator drives, autosave, hand-back note);<br/>player bar<br/>(play, −/+ speed, ↺ start of edit, next edit, chapter timeline, live);<br/>Changes / Files (tree, recent, search) / Boards (ADR 062: Notes + Mermaid preview,<br/>lazy Excalidraw Sketch, export) / Chat / Tools / Settings (voice lab) panes; growing ask box + chips<br/>src/domain/pair-pilot: controller, tool host (edit beats, minimal typing,<br/>partial edits, rollback on Stop; board tools: draw plan + wireframe kit,<br/>PNG render), BoardStore (id+type-bound saves, per-element merge), router, timeline (chapters, baselines) +<br/>playhead (holds the agent while behind), diff, context, WebSpeaker voices over<br/>the native macOS synth (NativeSynth) or the WebView's"]
            InlineComments["Inline File Comments (ADR 009)<br/>view zones in FileEditorView + comments-toggle<br/>reviewer↔agent via session.db, no MCP<br/>requires a linked session"]
            StatusBar["StatusBar<br/>Shortcuts + metadata"]
            ModesUI["Modes + Pipeline view (ADR 064)<br/>session-switch.switchMode: one mode control, hand-over as ADR 053<br/>Start dialog mode switch + PipelineSetupForm<br/>PipelineTile: steps, gate banner, log, runs, schedule, Settings, plan graph<br/>sidebar mode icon + step / Waiting for you<br/>domain: pipeline-engine (= Rust), pipelines, schedules"]
            Companion["Phone companion (ADR 033)<br/>src/companion: publisher + executor + runtime<br/>HMAC-checked requests, run at most once<br/>publishes phone sessions + their messages<br/>publishes session tiles; message = stop + --resume -i<br/>off by default; never in dev builds"]
            subgraph Files["Files"]
                FileBuffers["FileBufferRegistry<br/>Editable file buffers + dirty state"]
                Monaco["Monaco<br/>Lazy-loaded editor"]
            end
        end

        subgraph Backend["Rust Backend"]
            LibRS["lib.rs<br/>22 Tauri commands"]
            PtyRS["pty.rs<br/>PtyManager: spawn, write, resize, close"]
            ShellEnvRS["shell_env.rs<br/>login-shell PATH repair (macOS GUI launch)"]
            AgentSocketRS["agent_socket.rs<br/>Unix socket in $TMPDIR, 0600<br/>newline-JSON frames<br/>connect-then-unlink stale reclaim"]
            AgentRegistryRS["agent_registry.rs<br/>named commands + app-issued tokens<br/>scope via created_by_session<br/>command_log (actor = what app can prove)"]
            CompanionMsgRS["companion_messages.rs (ADR 033, 044)<br/>phone sessions + prompts + agent messages<br/>any session opens a thread on first send, 20/hour per tile<br/>200 per session, pruned after 3 days"]
            PipelinesRS["pipelines.rs + pipeline_engine.rs + pipeline_templates.rs (ADR 064)<br/>workstreams.mode; set_mode pauses / continues a run<br/>one run per workstream on its own session; busy session → pause<br/>templates: built-ins JSON + ~/.workstreams/pipelines/*.yaml<br/>gates, NEEDS INPUT, retries, event prompts, start at a step<br/>Inbox + phone thread pipeline:&lt;ws&gt;; retires old run tables after a backup"]
            ImageRS["diagram_image.rs (ADR 048)<br/>Prompt image: headless copilot -p via periodic_runner<br/>temp folder, 3-min timeout, ≤3 per tile, cancel by PID<br/>ok / not_available / blocked / timed_out / error<br/>PNG ≤ 1024 (image crate)"]
            ScheduleRS["pipeline_schedule.rs (ADR 064)<br/>20 s tick: presets ≥ 5 min, local time<br/>missed → planned afresh, busy → skipped<br/>one pipeline failing never stops the others<br/>3 failed starts → pause + Inbox<br/>then drains queued monitor events"]
            EventsRS["pipeline_events.rs (monitors, ADR 067)<br/>queue_batch (in the source's transaction) → start_queued:<br/>route by (source, subject) to subscribed threads<br/>monitor_events queue, dedup per thread<br/>watching_changed: no-replay boundary, in the change's transaction<br/>threads: monitor templates, or any template with an event picked for it<br/>one poll = one batch = one run ({{events}}, else added to the first step); 24 h cap → skipped with reason<br/>keepRuns trim; drained when a run ends or the thread is back in Pipeline<br/>prune: handled events past their source's redelivery (hourly)"]
            PairPilotRS["pair_pilot.rs (ADR 051)<br/>copilot-sdk 2.0.11, installed Copilot CLI over stdio<br/>one session per tile, each with its own CLI client; explicit model, resume by id<br/>view/glob/grep + 15 custom tools relayed to the tile (incl. delete_file ADR 059, show_file ADR 060, board tools ADR 062;<br/>read_board's PNG as a binary tool result); web, MCP, sub-agents,<br/>bash and built-in edits (ADR 057) behind the tile's gate (writes typed by the tile),<br/>serialized per tile (FIFO); run_command by process group + PID kill<br/>pair.* CLI relay to the tile after the DB lock<br/>release (ADR 053): returns once the session's CLI has stopped"]
            PrReviewRS["pr_review.rs (ADR 069)<br/>PR link → your repository; fetch by refs/pull, detached worktree<br/>both versions of each changed file from git; history with fixed arguments<br/>PR text and approved comments: Azure DevOps (az) / GitHub (gh api)"]
            PrReviewRunRS["pr_review_run.rs (ADR 069)<br/>background review: its own read-only SDK session,<br/>two agents with required models, report_findings checked<br/>pr_reviews: findings refused until the tour ended"]
            NativeSpeechRS["native_speech.rs (ADR 054, macOS)<br/>AVSpeechSynthesizer via objc2-avf-audio, on the main thread<br/>voices (Premium / Enhanced / default), speak / stop / pause / resume<br/>delegate → pair-speech events (start / finish / cancel)"]
            RunnerRS["periodic_runner.rs (ADR 046)<br/>headless copilot -p child process, JSONL parser<br/>ok / failed / needs_input; kill process group<br/>runs pipeline steps and prompt images"]
            DiffOrderRS["diff_order.rs (ADR 032)<br/>exact-file-set check<br/>file-set + content fingerprints<br/>freshness: current / content / files"]
            TopicsRS["topics.rs (ADR 063)<br/>topics, tags, repos, links, append-only topic_log<br/>triggers: every workstream has one topic<br/>one-time migration from lanes, after a backup"]
            HandoffRS["handoff.rs + session_fork.rs (ADR 063)<br/>plan (locked) → make (unlocked) → record (locked)<br/>start_prompts: first messages, handed over once<br/>agent_asks: briefs, full forks, Finish<br/>agent_turn.rs: asks Pipeline and Pairing agents in one headless turn<br/>full fork: copies ~/.copilot/session-state/&lt;id&gt;, then checks it opens"]
            PrInboxRS["pr_inbox.rs + pipeline_inbox.rs<br/>one app-lifetime polling worker, 120s<br/>repos = those PR reviews threads watch; each event → pr_event,<br/>recorded only when a thread took it (thread mutes)<br/>ado_monitor.rs: pipelines = those ADO pipeline watch threads watch,<br/>failed runs → ado_run_failed batches, triage entries,<br/>each thread's own worktree kept at the tip (prepare hook,<br/>on the step's deadline and Stop)<br/>pipeline_digest.rs: failure reports on the thread's schedule + step fetch (ADR 045, 047)<br/>pipeline_triage.rs: triage entries + cleanup of old triage worktrees<br/>inbox_mute.rs: one gate for every Inbox writer<br/>az token + strict ADO HTTP targets<br/>reviewer/author search + deep poll (cap 25)<br/>diff engine: comments, votes, gates, closure"]
            AgentCliRS["agent_cli.rs<br/>workstreams agent ...<br/>JSON stdout / human stderr / exit codes"]
            DbRS["db.rs<br/>SQLite schema + WAL<br/>retires the ADR 066 tables once, after a backup"]
            FileSystemProvider["FileSystemProvider trait<br/>OS / InMemory impls"]
        end
    end

    subgraph Storage["Persistence"]
        AppDB["workstreams.db<br/>(SQLite — workstreams, tiles, layouts, scrollback<br/>+ command_log audit/telemetry<br/>+ topics / tags / topic_log (ADR 063)<br/>+ start_prompts / agent_asks<br/>+ diff_orders<br/>+ diagram_boards / diagram_additions<br/>+ pair_boards (ADR 062)<br/>+ pipelines / pipeline_runs / pipeline_run_log<br/>+ pipeline_run_todo_history (ADR 064, 050)<br/>+ monitor_events (ADR 067))"]
        PrInboxDB["workstreams.db inbox state<br/>pr_inbox_state / baselines / seen / events<br/>pr_watchers (since when, per thread and role)<br/>ado_pipelines / ado_watchers / pipeline_events<br/>pipeline_digests / _runs (shared, current)<br/>/ _members (each report's own copy) (ADR 045)<br/>ado_report_consumed (per thread, ADR 067)<br/>pipeline_triages (ADR 047)<br/>agent_messages / inbox_tombstones (ADR 041)<br/>read entries expire after 5 days, startup + hourly<br/>role-scoped baselines + per-PR sub-state<br/>account-scoped dedup + durable read state"]
        CopilotDB["~/.copilot/session-store.db<br/>(read-only enrichment)"]
        CopilotSessionDB["~/.copilot/session-state/&lt;id&gt;/session.db<br/>(bound session — file_comments, RW)"]
    end


    subgraph OS["Host OS"]
        ConPTY["ConPTY / Unix PTY<br/>via portable-pty"]
        Shell["shell / interactive Copilot CLI"]
        GhCli["gh CLI<br/>(optional, for repo create)"]
        AzureCli["az account get-access-token<br/>30s timeout; token only in memory"]
        FileSystem["Filesystem"]
    end

    subgraph SyncCloud["User's SyncEngine server"]
        CompanionDoc["Companion Automerge document (schema 2: immutable strings)<br/>laptop: workstreams, topics, tags (as lanes), lastSeenAt<br/>laptop.tiles: session tiles (no transcript)<br/>requests: signed load / create / session / message<br/>sessions: phone-started sessions + agent messages<br/>movedTo: signed pointer when rotated (> 2 MB)<br/>+ ephemeral presence every 10s"]
    end

    PhoneApp["workstreams-companion<br/>(Android, Tauri 2 + React)<br/>signs requests with the pairing secret<br/>Messages + Sessions: threads, message any session"]
    ArtifactPages["workstreams-artifacts (public GitHub repo)<br/>self-contained HTML + gallery<br/>GitHub Actions deploys GitHub Pages"]
    ArtifactSkill["Global ws-artifact skill<br/>opt-in prompt instructions<br/>publish only public-safe HTML; verify live URL"]
    PhoneApp -- "Publish HTML artifacts: skill instruction in signed prompt" --> ArtifactSkill
    ArtifactSkill -- "agent commits + pushes; waits for deployment" --> ArtifactPages
    ArtifactPages -- "published URL in reply; opens in phone browser" --> PhoneApp

    subgraph Providers["External-integration boundary"]
        RemoteProv["RemoteRepoProvider trait<br/>GhCli / InMemory impls"]
        DiffRunner["DiffCommandRunner trait<br/>Real (git/gh) / Fake impls"]
        AdoAPI["ADO REST API<br/>authenticated identity + active PR pages<br/>JsonTransport: HTTPS / in-memory test responses"]
        PairPort["PairPilotPort (ADR 051)<br/>TauriPairPilot (Rust engine + SDK) /<br/>MemoryPairPilot (fake pair agent, E2E + dev)"]
    end

    App --> Sidebar
    App --> Companion
    Companion -- "publish list + presence<br/>write outcomes" --> CompanionDoc
    CompanionDoc -- "requests" --> Companion
    Companion -- "mountWorkstream / create / spawn_copilot_session(-i prompt)<br/>message: Ctrl+C, close, respawn --resume=id -i prompt" --> LibRS
    PhoneApp -- "Automerge sync over WebSocket" --> CompanionDoc
    App --> PrInboxUI
    Sidebar --> PrInboxUI
    PrInboxUI -- "Tauri: snapshot (+ sources not working) / read state / Stop tracking" --> PrInboxRS
    AgentRegistryRS -- "inbox.list / read / mute / message / mute_all_*" --> PrInboxRS
    PrInboxRS -- "queue_batch (pr_event, repo · ado_run_failed, pipeline)<br/>Stop tracking → the repo's thread" --> EventsRS
    App --> PlanningUI["Planning view (ADR 039)<br/>Sprint · Features · Plan sprint · Plan feature<br/>draft → Publish to ADO"]
    PlanningUI -- "Tauri: planning_*" --> PlanningRS["ado_planning.rs<br/>team link, WIQL + batch reads<br/>draft in settings; publish with test /rev"]
    AgentRegistryRS -- "planning.*" --> PlanningRS
    PlanningRS --> AzureCli
    PlanningRS -- "bounded HTTPS (GET / POST / PATCH)" --> AdoAPI
    App --> SyncMonUI["Sync server dot (ADR 040, 067) → opens the Sync server thread<br/>rules in TS: once per problem, the thread's mutes + thresholds<br/>desktop notifications"]
    SyncMonUI -- "Tauri: sync_monitor_*" --> SyncMonRS["sync_monitor.rs<br/>check every 2 min while a Sync server thread watches · 24 h of checks<br/>problems in SQLite; alerts → sync_problem events"]
    SyncMonRS -- "queue_batch (sync_problem, server)" --> EventsRS
    AgentRegistryRS -- "sync.*" --> SyncMonRS
    SyncMonRS -- "/health + /health/vitals (MONITOR_KEY)" --> SyncCloud
    AgentRegistryRS -- "diff.order.set / get" --> DiffOrderRS
    AgentRegistryRS -- "companion.send (any session, 20/hour)" --> CompanionMsgRS
    App --> ModesUI
    ModesUI -- "Edit a template: explorer-nav,<br/>or a new Repo Explorer on the file (ADR 066)" --> RepoExplorer
    ModesUI -- "Tauri: workstream_set_mode, pipeline_* (start, approve, answer, run_now, schedule, …)<br/>events: pipeline-run" --> PipelinesRS
    RunnerRS -- "copilot -p ... --session-id|--resume<br/>--no-ask-user --output-format json" --> CopilotCLI["Copilot CLI (non-interactive)"]
    PlanTile -- "Tauri: query_session_todos / todo_deps / review_findings, git_log<br/>(graph poll 1 min + drill-down)" --> CopilotSessionDB
    PipelinesRS -- "re-read todos after each tool call (ADR 050)" --> CopilotSessionDB
    PipelinesRS -- "execute + kill_tree" --> RunnerRS
    PipelinesRS -- "pipelines / pipeline_runs / pipeline_run_log, agent_messages, companion threads" --> AppDB
    ScheduleRS -- "pipeline_schedule::tick → pipelines::start" --> PipelinesRS
    EventsRS -- "drain → pipelines::start_at_time (trigger event, batch)" --> PipelinesRS
    EventsRS -- "monitor_events" --> AppDB
    AgentRegistryRS -- "pipeline.event" --> EventsRS
    AgentRegistryRS -- "pipeline.* / ws.mode (relayed to the UI)<br/>ws.branch_off work_mode=" --> PipelinesRS
    HandoffRS -- "record: main tile of the chosen mode + pipeline settings" --> PipelinesRS
    CompanionMsgRS -- "companion_sessions / companion_messages" --> AppDB
    RepoExplorer -- "get_diff_order (sort + drift markers)" --> DiffOrderRS
    DiffOrderRS -- "diff_orders table" --> AppDB
    PrInboxRS --> AzureCli
    PrInboxRS -- "bounded HTTPS; redirects refused" --> AdoAPI
    PrInboxRS --> PrInboxDB
    App --> TileGrid
    TileGrid --> Terminal
    TileGrid --> RepoExplorer
    TileGrid --> SessionMeta
    TileGrid --> PlanTile
    PlanTile --> GrillAnswer
    PlanTile --> AcceptanceReview
    AcceptanceReview -- "invoke: read_text_file, write_text_file (expected hash),<br/>read_file_base64, list_directory" --> LibRS
    PlanTile -- "Edit/Preview/Slides" --> FileBuffers
    GrillAnswer -- "invoke: read_text_file, write_text_file (expected hash),<br/>read_file_base64, get/set_setting" --> LibRS
    TileGrid --> DiagramTile
    TileGrid --> PairPilotTile
    PairPilotTile -- "Tauri: pair_send / pair_tool_result / pair_abort / pair_run_command / pair_cli_reply<br/>events: pair-pilot-tool / -gate / -event / -term / -cli" --> PairPilotRS
    PairPilotRS -- "SDK over stdio (user's login)" --> CopilotCLI
    PairPilotTile -- "Tauri: pr_review_* (changes, text, history, run, findings, post)<br/>event: pr-review-changed" --> PrReviewRS
    PairPilotTile --> PrReviewRunRS
    PrReviewRunRS -- "SDK over stdio, read-only" --> CopilotCLI
    PairPilotTile -- "Tauri: speech_list_voices / speech_speak / speech_stop<br/>events: pair-speech" --> NativeSpeechRS
    AgentRegistryRS -- "pair.start/say/pause/resume/status/seek/live/speed/settings/wheel/switch<br/>resolved under the lock, relayed after" --> PairPilotRS
    PairPilotTile -- "config: session id, model, transcript" --> AppDB
    TileGrid -- "Switch ⇄ (ADR 053): session_handoff_state, close_terminal / pair_release,<br/>switch_tile_type, then resume the same Copilot session on the other side" --> PairPilotRS
    RepoExplorer -- ".excalidraw files as a canvas" --> DiagramTile
    DiagramTile -- "diagram_list/save_scene/additions" --> AppDB
    AgentRegistryRS -- "diagram.list/get/add (queue Mermaid)<br/>diagram.prompt_image / add_image" --> AppDB
    DiagramTile -- "Tauri: diagram_prompt_image / image_start / image_cancel" --> ImageRS
    ImageRS -- "copilot -p ... --session-id=U --model …<br/>reads ~/.copilot/session-state/U/images" --> CopilotCLI
    ImageRS -- "diagram_additions (ready / failed)<br/>event: state-changed" --> AppDB
    App --> StatusBar
    App -- "close-requested / switch guard" --> FileBuffers

    Terminal -- "invoke: write_to_pty, resize_pty" --> LibRS
    LibRS -- "emit: pty-output-{id}" --> Terminal
    Sidebar -- "invoke: create/list workstreams" --> LibRS
    RepoExplorer --> FileBuffers
    RepoExplorer --> InlineComments
    SessionMeta --> FileBuffers
    FileBuffers --> Monaco
    FileBuffers -- "invoke: read/write/watch/canonicalize" --> LibRS

    LibRS --> PtyRS
    PtyRS --> ShellEnvRS
    LibRS --> DbRS
    PtyRS --> ConPTY
    ConPTY --> Shell
    DbRS --> AppDB
    LibRS -- "read-only query" --> CopilotDB
    LibRS --> FileSystemProvider
    FileSystemProvider --> FileSystem
    LibRS -- "create_git_repo" --> RemoteProv
    RemoteProv -- "gh repo create" --> GhCli
    LibRS -- "open bound session.db RW<br/>(busy_timeout) + ensure file_comments" --> CopilotSessionDB
    InlineComments -- "invoke: list/add/reply/update/<br/>set-status/delete_session_file_comment" --> LibRS
    Agent["Copilot agent (built-in sql tool)"] -- "SELECT/INSERT/UPDATE file_comments<br/>(file-comments skill)" --> CopilotSessionDB
    Agent -- "workstreams agent call ws.create ...<br/>(workstreams skill, no MCP)" --> AgentCliRS
    AgentCliRS -- "newline-JSON + app-issued token" --> AgentSocketRS
    AgentSocketRS --> AgentRegistryRS
    AgentRegistryRS -- "reuses the UI's own command core" --> LibRS
    AgentRegistryRS -- "command_log" --> AppDB
    AgentRegistryRS -- "state-changed event" --> Frontend
    LibRS -- "emit: tile-created (create_tile)" --> App
    App -- "listen: tile-created<br/>route by tile.workstream_id" --> TileGrid
    Sidebar -- "invoke: create_worktree / remove_worktree<br/>(fire-and-forget, background thread)" --> LibRS
    LibRS -- "emit: worktree-progress<br/>{workstreamId, op, phase, status}" --> App
    App -- "listen: worktree-progress<br/>reduce → sidebar provisioning/archiving UI" --> Sidebar
    LibRS --> DiffRunner
    DiffRunner -- "git diff / gh pr diff" --> FileSystem
```

Tasks, the Code Review, Code Walkthrough and Workbench tiles, the old viewer tiles and learning packs were removed ([ADR 066](adrs/066-remove-unused-features.md)).
