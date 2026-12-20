# System Architecture — Workstreams

```mermaid
graph TB
    subgraph Tauri["Tauri v2 Desktop App"]
        subgraph Frontend["React Frontend (WebView2)"]
            App["App.tsx<br/>Root shell"]
            Sidebar["WorkstreamSidebar<br/>List/create/switch<br/>loaded set restored at startup (ADR 029)<br/>tiles mount lazily on first visit"]
            PrInboxUI["Inbox (ADR 030, 031, 038)<br/>per-repo watch mode + one unread badge<br/>PR events grouped per PR<br/>pipeline runs grouped per pipeline + Pipelines manager<br/>read/unread + open ADO<br/>global mutes by kind/subject/outcome (ADR 036)<br/>agent messages grouped per workstream (ADR 041)<br/>failure reports on per-pipeline schedules + triage entries,<br/>Triage now / Open in new workstream (ADR 047), Mute all (ADR 045)<br/>local snapshot refresh every 5s"]
            TileGrid["TileGrid<br/>Adaptive tiling layout"]
            Terminal["TerminalTile<br/>xterm.js + FitAddon + SerializeAddon"]
            CodeView["CodeViewerTile<br/>Monaco Editor (read-only)"]
            DocView["DocViewerTile<br/>MarkdownView (VS Code style)<br/>+ Mermaid + Prism highlighting<br/>+ Present (slides) mode"]
            RepoExplorer["RepoExplorerTile<br/>Files / Diff / Log / Hooks / Search"]
            SessionMeta["SessionMetaTile<br/>Session + file detail"]
            Workbench["WorkbenchTile<br/>Workbench file detail"]
            PlanTile["PlanTile (ADR 034, 049, 050)<br/>session features: overview / acceptance / graph<br/>Graph: lazy React Flow + dagre, live, todo drawer<br/>Grill tab: Answer mode (default) + Edit/Preview/Slides<br/>feature runs: New feature run dialog, stage strip, banners,<br/>Log / Changes / Config; src/domain/feature-run-engine (pure)"]
            AcceptanceReview["AcceptanceReviewView (ADR 037)<br/>domain/acceptance: parse + one-line mark writers<br/>storyboards from acceptance-assets/ (sandboxed)<br/>validation screenshots read-only; no writes once approved"]
            GrillAnswer["GrillAnswerView (ADR 034)<br/>domain/grill: parse + one-slot writers<br/>CAS write + 2s poll; sandboxed srcdoc prototypes<br/>assets only from grill-assets/"]
            CodeReview["CodeReviewTile — hidden by default (ADR 035)<br/>diff-first PR-style review (ADR 014)<br/>inline comments + in-place edit<br/>reviewer↔agent via session.db, no MCP<br/>manual Sync (no poll)"]
            DiagramTile["DiagramTile (ADR 043)<br/>Excalidraw boards, lazy-loaded<br/>Mermaid import + software palette<br/>Save to file / export / copy<br/>draws queued agent additions<br/>Prompt image: dialog, placeholders, swap-in (ADR 048)"]
            PairPilotTile["PairPilotTile (ADR 051, ADR 052, ADR 054)<br/>start screen + model picker; file header (edit n of m, change marks' mode +<br/>baseline, Follow, Open file… Cmd+P → Files pane, ADR 061); read-only Monaco with the agent's caret,<br/>subtitles, chapter cards, change marks + inline diff, thinking card; Take the wheel<br/>(ADR 055: editable Monaco while the navigator drives, autosave, hand-back note);<br/>player bar<br/>(play, −/+ speed, ↺ start of edit, next edit, chapter timeline, live);<br/>Changes / Files (tree, recent, search) / Boards (ADR 062: Notes + Mermaid preview,<br/>lazy Excalidraw Sketch, export) / Chat / Tools / Settings (voice lab) panes; growing ask box + chips<br/>src/domain/pair-pilot: controller, tool host (edit beats, minimal typing,<br/>partial edits, rollback on Stop; board tools: draw plan + wireframe kit,<br/>PNG render), BoardStore (id+type-bound saves, per-element merge), router, timeline (chapters, baselines) +<br/>playhead (holds the agent while behind), diff, context, WebSpeaker voices over<br/>the native macOS synth (NativeSynth) or the WebView's"]
            LoopControl["LoopControlTile (ADR 021/022/023) — hidden by default (ADR 035)<br/>Definitions: shared YAML editor<br/>Run: catalog + controls/evidence<br/>human Approve/Revise/Reject"]
            InlineComments["Inline File Comments (ADR 009)<br/>view zones in FileEditorView + comments-toggle<br/>reviewer↔agent via session.db, no MCP<br/>requires a linked session"]
            TaskBoard["TaskBoard (ADR 020, sunset by ADR 028)<br/>hidden behind the tasks flag; code + data kept<br/>global board, not a tile<br/>7 columns + label swimlanes<br/>subtasks / labels / event feed"]
            QuickNote["WorkstreamQuickNote (still shipped)<br/>log a note to this workstream's task<br/>the part that survived; seeds the future per-workstream log"]
            DevlogRender["devlog-render.ts<br/>renders the daily page (pure)"]
            StatusBar["StatusBar<br/>Shortcuts + metadata"]
            Schedules["Periodic sessions (ADR 044/046)<br/>src/domain/periodic-schedules: presets, nextRunAfter (DST-safe), due rules<br/>schedule-runner: 15s tick, skip while a run goes, no catch-up<br/>auto-pause after 3 failed/timed-out runs; paused while open interactively<br/>PeriodicSessionTile (run log, reply box), Schedules modal, sidebar clock<br/>notify.ts: Inbox + phone thread posts"]
            Companion["Phone companion (ADR 033)<br/>src/companion: publisher + executor + runtime<br/>HMAC-checked requests, run at most once<br/>publishes phone sessions + their messages<br/>publishes session tiles; message = stop + --resume -i<br/>off by default; never in dev builds"]
            subgraph Files["Files"]
                FileBuffers["FileBufferRegistry<br/>Editable file buffers + dirty state"]
                Monaco["Monaco<br/>Lazy-loaded editor"]
            end
        end

        subgraph Backend["Rust Backend"]
            LibRS["lib.rs<br/>22 Tauri commands"]
            PtyRS["pty.rs<br/>PtyManager: spawn, write, resize, close"]
            LoopRS["loops.rs<br/>durable goal-loop controller<br/>repeated orchestration + task ledger<br/>dedupe + controls"]
            LoopAgentRS["loop_agent.rs<br/>Rust Copilot SDK runtime<br/>SDK + scripted implementations"]
            LoopVerifierRS["loop_verifier.rs<br/>bounded external verification<br/>process-group timeout + output cap"]
            LoopDefinitionRS["loop_definition.rs<br/>strict YAML parser + catalog<br/>path resolution + SHA-256 snapshot"]
            ShellEnvRS["shell_env.rs<br/>login-shell PATH repair (macOS GUI launch)"]
            CodeTraceRS["code_traces index<br/>list/get/delete/index + staleness"]
            TasksRS["tasks.rs<br/>tasks / subtasks / labels / task_events<br/>ISO-8601 timestamps, append-only events"]
            DevlogRS["devlog.rs<br/>write + commit + push<br/>refuses to clobber hand-written pages"]
            AgentSocketRS["agent_socket.rs<br/>Unix socket in $TMPDIR, 0600<br/>newline-JSON frames<br/>connect-then-unlink stale reclaim"]
            AgentRegistryRS["agent_registry.rs<br/>named commands + app-issued tokens<br/>scope via created_by_session<br/>command_log (actor = what app can prove)"]
            LearningRS["learning_jobs.rs + learning_runner.rs (ADR 042)<br/>Rust Pocket job ledger, one lock-free worker<br/>fixed rustc / cargo test --offline per job dir<br/>harness + content version travel with each request<br/>learning_ai.rs: tutor via tool-less copilot -p"]
            CompanionMsgRS["companion_messages.rs (ADR 033, 044)<br/>phone sessions + prompts + agent messages<br/>any session opens a thread on first send, 20/hour per tile<br/>200 per session, pruned after 3 days"]
            SchedulesRS["periodic_schedules.rs (ADR 044/046)<br/>periodic_schedules: one per Periodic session tile + its session id<br/>validates presets (at least 5 min); archive pauses; one-time migration"]
            ImageRS["diagram_image.rs (ADR 048)<br/>Prompt image: headless copilot -p via periodic_runner<br/>temp folder, 3-min timeout, ≤3 per tile, cancel by PID<br/>ok / not_available / blocked / timed_out / error<br/>PNG ≤ 1024 (image crate)"]
            FeatureRunsRS["feature_runs.rs + feature_run_engine.rs (ADR 049)<br/>one headless session per run, a turn per stage (no time limit)<br/>gates, NEEDS INPUT, retry once → failure gate, Kill stage by PID<br/>event prompts + chains; worktree + child workstream<br/>Inbox needs-you always, phone per run; restart → failure gate<br/>todo status history: session todos re-read per tool call (ADR 050)"]
            PairPilotRS["pair_pilot.rs (ADR 051)<br/>copilot-sdk 2.0.11, installed Copilot CLI over stdio<br/>one session per tile, each with its own CLI client; explicit model, resume by id<br/>view/glob/grep + 15 custom tools relayed to the tile (incl. delete_file ADR 059, show_file ADR 060, board tools ADR 062;<br/>read_board's PNG as a binary tool result); web, MCP, sub-agents,<br/>bash and built-in edits (ADR 057) behind the tile's gate (writes typed by the tile),<br/>serialized per tile (FIFO); run_command by process group + PID kill<br/>pair.* CLI relay to the tile after the DB lock<br/>release (ADR 053): returns once the session's CLI has stopped"]
            NativeSpeechRS["native_speech.rs (ADR 054, macOS)<br/>AVSpeechSynthesizer via objc2-avf-audio, on the main thread<br/>voices (Premium / Enhanced / default), speak / stop / pause / resume<br/>delegate → pair-speech events (start / finish / cancel)"]
            RunnerRS["periodic_runner.rs + periodic_runs.rs (ADR 046)<br/>headless copilot -p child process, JSONL parser<br/>ok / failed / timed_out (60 min, kill process group) / needs_input<br/>run log: newest 50 per tile + events files"]
            DiffOrderRS["diff_order.rs (ADR 032)<br/>exact-file-set check<br/>file-set + content fingerprints<br/>freshness: current / content / files"]
            WorkLanesRS["work_lanes + lane_id<br/>named folders for related workstreams<br/>unique names, ON DELETE SET NULL"]
            PullRequestsRS["pull_requests.rs<br/>ADO PR URL parsing<br/>canonical identity for dedup<br/>link storage only, no network"]
            PrInboxRS["pr_inbox.rs + pipeline_inbox.rs<br/>one app-lifetime polling worker, 120s<br/>pipelines added by link, checked after PRs (ADR 038)<br/>pipeline_digest.rs: scheduled failure reports + step fetch (ADR 045, 047)<br/>pipeline_triage.rs: headless triage via periodic_runner,<br/>hidden worktrees, verdict, cap, cleanup (ADR 047)<br/>inbox_mute.rs: one gate for every Inbox writer<br/>az token + strict ADO HTTP targets<br/>reviewer/author search + deep poll (cap 25)<br/>diff engine: comments, votes, gates, closure"]
            AgentCliRS["agent_cli.rs<br/>workstreams agent ...<br/>JSON stdout / human stderr / exit codes"]
            DbRS["db.rs<br/>SQLite schema + WAL"]
            FileSystemProvider["FileSystemProvider trait<br/>OS / InMemory impls"]
        end
    end

    subgraph Storage["Persistence"]
        AppDB["workstreams.db<br/>(SQLite — workstreams, tiles, layouts, scrollback<br/>+ command_log audit/telemetry<br/>+ workstream_pull_requests N:M links<br/>+ work_lanes<br/>+ diff_orders<br/>+ diagram_boards / diagram_additions<br/>+ pair_boards (ADR 062)<br/>+ periodic_schedules (ADR 044) / periodic_runs (ADR 046)<br/>+ feature_runs / feature_run_log (ADR 049)<br/>+ feature_run_todo_history (ADR 050))"]
        PrInboxDB["workstreams.db inbox state<br/>pr_inbox_config / baselines / seen / events<br/>pipeline_watches / pipeline_events<br/>pipeline_digests / pipeline_digest_runs (ADR 045)<br/>pipeline_triages / pipeline_triage_starts (ADR 047)<br/>agent_messages / inbox_tombstones (ADR 041)<br/>read entries expire after 5 days, startup + hourly<br/>role-scoped baselines + per-PR sub-state<br/>account-scoped dedup + durable read state"]
        LoopDB["workstreams.db loop ledger<br/>specs / runs / tasks / verifications<br/>evaluations / human approvals / events"]
        LoopYAML["bound session-state/files/loops/*.loop.yaml<br/>loop definition authority"]
        CopilotDB["~/.copilot/session-store.db<br/>(read-only enrichment)"]
        CopilotSessionDB["~/.copilot/session-state/&lt;id&gt;/session.db<br/>(bound session — reviews + review_comments<br/>+ file_comments, RW)"]
    end

    subgraph Wiki["User wiki (git)"]
        DevlogDir["devlog/&lt;fy&gt;/YYYY-MM-DD.md<br/>one-way export, never read back"]
    end

    subgraph OS["Host OS"]
        ConPTY["ConPTY / Unix PTY<br/>via portable-pty"]
        Shell["shell / interactive Copilot CLI"]
        CopilotServer["Bundled compatible Copilot CLI<br/>server mode / JSON-RPC"]
        VerifierProcess["Verifier process group<br/>program + argument array"]
        GhCli["gh CLI<br/>(optional, for repo create)"]
        AzureCli["az account get-access-token<br/>30s timeout; token only in memory"]
        FileSystem["Filesystem"]
    end

    subgraph SyncCloud["User's SyncEngine server"]
        CompanionDoc["Companion Automerge document (schema 2: immutable strings)<br/>laptop: workstreams, lanes, lastSeenAt<br/>laptop.tiles: session tiles (no transcript)<br/>requests: signed load / create / session / message<br/>sessions: phone-started sessions + agent messages<br/>movedTo: signed pointer when rotated (> 2 MB)<br/>+ ephemeral presence every 10s"]
        LearningDoc["Rust Pocket learning document (ADR 042)<br/>requests: signed check / help, harness travels along<br/>results: signed, bound to the request hash<br/>laptop.lastSeenAt + ephemeral presence"]
    end

    RustPocket["rust-pocket<br/>(Android, Tauri 2 + React)<br/>own pairing key; Automerge in a worker"]
    RustPocket -- "Automerge sync over WebSocket" --> LearningDoc
    LearningRelay["src/learning: relay + Settings section<br/>admit: shape, learning key, freshness<br/>never in dev builds"]
    App --> LearningRelay
    LearningDoc -- "requests" --> LearningRelay
    LearningRelay -- "signed results + presence" --> LearningDoc
    LearningRelay -- "learning_enqueue / learning_job" --> LearningRS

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
    PrInboxUI -- "Tauri: configure / snapshot / read state" --> PrInboxRS
    AgentRegistryRS -- "inbox.configure / list / read / message / pipeline_* / triage / triage_cap / mute_all_*" --> PrInboxRS
    AgentRegistryRS -- "learning.check / learning.help / learning.jobs" --> LearningRS
    App --> PlanningUI["Planning view (ADR 039)<br/>Sprint · Features · Plan sprint · Plan feature<br/>draft → Publish to ADO"]
    PlanningUI -- "Tauri: planning_*" --> PlanningRS["ado_planning.rs<br/>team link, WIQL + batch reads<br/>draft in settings; publish with test /rev"]
    AgentRegistryRS -- "planning.*" --> PlanningRS
    PlanningRS --> AzureCli
    PlanningRS -- "bounded HTTPS (GET / POST / PATCH)" --> AdoAPI
    App --> SyncMonUI["Sync server dot + panel (ADR 040)<br/>rules in TS: once per problem, mutes<br/>Inbox entries + desktop notifications"]
    SyncMonUI -- "Tauri: sync_monitor_*" --> SyncMonRS["sync_monitor.rs<br/>check every 2 min · 24 h of checks<br/>problems + events in SQLite"]
    AgentRegistryRS -- "sync.*" --> SyncMonRS
    SyncMonRS -- "/health + /health/vitals (MONITOR_KEY)" --> SyncCloud
    AgentRegistryRS -- "diff.order.set / get" --> DiffOrderRS
    AgentRegistryRS -- "companion.send (any session, 20/hour)" --> CompanionMsgRS
    App --> Schedules
    Schedules -- "Tauri: periodic_run_start / list / get / skip<br/>events: periodic-run" --> RunnerRS
    RunnerRS -- "copilot -p ... --session-id|--resume<br/>--no-ask-user --output-format json" --> CopilotCLI["Copilot CLI (non-interactive)"]
    RunnerRS -- "periodic_runs" --> AppDB
    PlanTile -- "Tauri: feature_run_* (start, approve, answer, kill_stage, …)<br/>events: feature-run" --> FeatureRunsRS
    PlanTile -- "Tauri: query_session_todos / todo_deps / review_findings, git_log<br/>(graph poll 1 min + drill-down)" --> CopilotSessionDB
    FeatureRunsRS -- "re-read todos after each tool call (ADR 050)" --> CopilotSessionDB
    FeatureRunsRS -- "execute + kill_tree" --> RunnerRS
    FeatureRunsRS -- "feature_runs / feature_run_log, agent_messages, companion threads" --> AppDB
    Schedules -- "Tauri: schedule_list / create / update / delete<br/>inbox_post_app_message on auto-pause" --> SchedulesRS
    AgentRegistryRS -- "schedule.create / list / run / pause / resume / delete<br/>state-changed: schedule" --> SchedulesRS
    SchedulesRS -- "periodic_schedules" --> AppDB
    CompanionMsgRS -- "companion_sessions / companion_messages" --> AppDB
    RepoExplorer -- "get_diff_order (sort + drift markers)" --> DiffOrderRS
    DiffOrderRS -- "diff_orders table" --> AppDB
    PrInboxRS --> AzureCli
    PrInboxRS -- "bounded HTTPS; redirects refused" --> AdoAPI
    PrInboxRS --> PrInboxDB
    App --> TileGrid
    TileGrid --> Terminal
    TileGrid --> CodeView
    TileGrid --> DocView
    TileGrid --> RepoExplorer
    TileGrid --> SessionMeta
    TileGrid --> Workbench
    TileGrid --> PlanTile
    PlanTile --> GrillAnswer
    PlanTile --> AcceptanceReview
    AcceptanceReview -- "invoke: read_text_file, write_text_file (expected hash),<br/>read_file_base64, list_directory" --> LibRS
    PlanTile -- "Edit/Preview/Slides" --> FileBuffers
    GrillAnswer -- "invoke: read_text_file, write_text_file (expected hash),<br/>read_file_base64, get/set_setting" --> LibRS
    TileGrid --> CodeReview
    TileGrid --> LoopControl
    TileGrid --> DiagramTile
    TileGrid --> PairPilotTile
    PairPilotTile -- "Tauri: pair_send / pair_tool_result / pair_abort / pair_run_command / pair_cli_reply<br/>events: pair-pilot-tool / -gate / -event / -term / -cli" --> PairPilotRS
    PairPilotRS -- "SDK over stdio (user's login)" --> CopilotCLI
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
    App --> TaskBoard
    App --> QuickNote
    TaskBoard --> DevlogRender
    TaskBoard -- "invoke: list/create/update tasks<br/>labels, subtasks, events" --> TasksRS
    QuickNote -- "invoke: add_task_event (manual)" --> TasksRS
    TaskBoard -- "invoke: export_devlog_day(rendered)" --> DevlogRS
    TasksRS --> AppDB
    DevlogRS -- "write + git commit/push<br/>guard: generated_by front matter" --> DevlogDir
    CodeView -- "invoke: read_file" --> LibRS
    DocView -- "invoke: read_file" --> LibRS
    RepoExplorer --> FileBuffers
    RepoExplorer --> InlineComments
    SessionMeta --> FileBuffers
    Workbench --> FileBuffers
    LoopControl -- "edit selected .loop.yaml" --> FileBuffers
    FileBuffers --> Monaco
    FileBuffers -- "invoke: read/write/watch/canonicalize" --> LibRS

    LibRS --> PtyRS
    LibRS --> LoopRS
    LoopControl -- "invoke: list/run definition<br/>snapshot/control" --> LoopRS
    LoopControl -- "catalog metadata" --> LoopDefinitionRS
    LoopDefinitionRS --> LoopYAML
    LoopRS --> LoopDefinitionRS
    LoopRS --> LoopAgentRS
    LoopAgentRS --> CopilotServer
    LoopRS --> LoopVerifierRS
    LoopVerifierRS --> VerifierProcess
    LoopRS --> LoopDB
    PtyRS --> ShellEnvRS
    LibRS --> DbRS
    LibRS --> CodeTraceRS
    CodeTraceRS --> DbRS
    PtyRS --> ConPTY
    ConPTY --> Shell
    DbRS --> AppDB
    LibRS -- "read-only query" --> CopilotDB
    LibRS --> FileSystemProvider
    FileSystemProvider --> FileSystem
    LibRS -- "create_git_repo" --> RemoteProv
    RemoteProv -- "gh repo create" --> GhCli
    CodeReview -- "invoke: code_review_diff_files/sides,<br/>create/get/list review, add/list/set comment,<br/>complete_code_review" --> LibRS
    LibRS -- "code_review: open bound session.db RW<br/>(busy_timeout) + ensure reviews/review_comments<br/>+ file_comments" --> CopilotSessionDB
    CodeReview -- "manual Sync: list_review_comments" --> LibRS
    InlineComments -- "invoke: list/add/reply/update/<br/>set-status/delete_session_file_comment" --> LibRS
    Agent["Copilot agent (built-in sql tool)"] -- "SELECT/INSERT/UPDATE review_comments + file_comments<br/>(code-review / file-comments skills)" --> CopilotSessionDB
    Agent -- "workstreams agent call ws.create ...<br/>(workstreams skill, no MCP)" --> AgentCliRS
    AgentCliRS -- "newline-JSON + app-issued token" --> AgentSocketRS
    AgentSocketRS --> AgentRegistryRS
    AgentRegistryRS -- "reuses the UI's own command core" --> LibRS
    AgentRegistryRS --> PullRequestsRS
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
