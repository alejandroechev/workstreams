/**
 * The native Pair Pilot port (ADR 051): the Rust engine's commands, and its
 * per-tile events (tool calls, agent events, command output, pair.* CLI
 * requests) filtered to the tile that subscribed.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  BuiltinRequest,
  CommitOutcome,
  PairFile,
  PairAgentEvent,
  PairAgentHandlers,
  PairCliRequest,
  PairCommandResult,
  PairPilotPort,
  PairSendRequest,
  PairSwitchRequest,
} from "../domain/pair-pilot/types";

export const PAIR_TOOL_EVENT = "pair-pilot-tool";
export const PAIR_GATE_EVENT = "pair-pilot-gate";
export const PAIR_AGENT_EVENT = "pair-pilot-event";
export const PAIR_TERM_EVENT = "pair-pilot-term";
export const PAIR_CLI_EVENT = "pair-pilot-cli";

type Tagged<T> = T & { tileId: string };

/** Subscribes now and returns a synchronous unsubscribe, even before `listen` resolves. */
function subscribe<T>(event: string, handler: (payload: T) => void): () => void {
  let off: UnlistenFn | null = null;
  let cancelled = false;
  void listen<T>(event, (e) => {
    if (!cancelled) handler(e.payload);
  }).then((fn) => {
    if (cancelled) fn();
    else off = fn;
  });
  return () => {
    cancelled = true;
    off?.();
  };
}

export class TauriPairPilot implements PairPilotPort {
  async listModels(cliCommand?: string | null): Promise<string[]> {
    return (await invoke<string[]>("pair_list_models", { cliCommand: cliCommand ?? null })) ?? [];
  }

  connect(tileId: string, handlers: PairAgentHandlers): () => void {
    const offTools = subscribe<Tagged<{ callId: string; name: string; args: Record<string, unknown>; generation?: number; mountId?: string }>>(PAIR_TOOL_EVENT, (p) => {
      if (p.tileId !== tileId) return;
      // Acknowledge first: the engine fails a call no tile picks up. Replies
      // carry the mount the engine relayed it for; it refuses any other.
      const mountId = p.mountId ?? "";
      void invoke("pair_tool_ack", { tileId, mountId, callId: p.callId })
        .then(() => handlers.onToolCall({ callId: p.callId, name: p.name, args: p.args ?? {}, generation: p.generation, mountId: p.mountId }))
        .catch((e: unknown) => `ERROR: ${e instanceof Error ? e.message : String(e)}`)
        .then((result) => invoke("pair_tool_result", { tileId, mountId, callId: p.callId, result }));
    });
    // A built-in read asks the tile's gate; it is answered (approved) only at live.
    const offGates = subscribe<Tagged<{ callId: string; generation?: number; mountId?: string; request?: BuiltinRequest }>>(PAIR_GATE_EVENT, (p) => {
      if (p.tileId !== tileId) return;
      const mountId = p.mountId ?? "";
      void invoke("pair_tool_ack", { tileId, mountId, callId: p.callId })
        .then(() => (handlers.onGate ? handlers.onGate({ callId: p.callId, generation: p.generation, mountId: p.mountId, request: p.request }) : "denied"))
        .catch(() => "denied")
        .then((result) => invoke("pair_tool_result", { tileId, mountId, callId: p.callId, result }));
    });
    const offEvents = subscribe<Tagged<PairAgentEvent>>(PAIR_AGENT_EVENT, (p) => {
      if (p.tileId !== tileId) return;
      const { tileId: _tile, ...event } = p;
      handlers.onEvent(event as PairAgentEvent);
    });
    return () => {
      offTools();
      offGates();
      offEvents();
    };
  }

  async send(tileId: string, req: PairSendRequest): Promise<{ sessionId: string }> {
    const sessionId = await invoke<string>("pair_send", {
      tileId,
      mountId: req.mountId,
      cwd: req.cwd,
      model: req.model,
      prompt: req.prompt,
      sessionId: req.sessionId,
      cliCommand: req.cliCommand ?? null,
      ...(req.review ? { review: true } : {}),
    });
    return { sessionId };
  }

  async abort(tileId: string, mountId: string): Promise<number> {
    return (await invoke<number>("pair_abort", { tileId, mountId })) ?? 0;
  }

  async close(tileId: string, mountId: string): Promise<void> {
    await invoke("pair_close", { tileId, mountId });
  }

  async readFile(root: string, path: string): Promise<PairFile | null> {
    return (await invoke<PairFile | null>("pair_read_file", { root, path })) ?? null;
  }

  async commitFile(root: string, path: string, content: string, expectedHash: string | null, opId: string): Promise<CommitOutcome> {
    return invoke<CommitOutcome>("pair_commit_file", { root, path, content, expectedHash, opId });
  }

  async deletePath(root: string, path: string): Promise<{ removed: Array<{ path: string; content: string | null }>; dir: boolean; total?: number } | null> {
    return (await invoke<{ removed: Array<{ path: string; content: string | null }>; dir: boolean; total: number } | null>("pair_delete_path", { root, path })) ?? null;
  }

  async cancelOp(opId: string): Promise<void> {
    await invoke("pair_cancel_op", { opId });
  }

  async listFiles(root: string): Promise<string[]> {
    return (await invoke<string[]>("pair_list_files", { root })) ?? [];
  }

  async snapshot(root: string): Promise<Record<string, string>> {
    return (await invoke<Record<string, string>>("pair_snapshot", { root })) ?? {};
  }

  async runCommand(
    tileId: string,
    req: { mountId: string; runId: string; cwd: string; command: string; timeoutMs: number },
    onOutput: (data: string) => void,
  ): Promise<PairCommandResult> {
    const off = subscribe<Tagged<{ mountId?: string; runId: string; data: string }>>(PAIR_TERM_EVENT, (p) => {
      if (p.tileId === tileId && p.mountId === req.mountId && p.runId === req.runId) onOutput(p.data);
    });
    try {
      return await invoke<PairCommandResult>("pair_run_command", { tileId, mountId: req.mountId, runId: req.runId, cwd: req.cwd, command: req.command, timeoutMs: req.timeoutMs });
    } finally {
      off();
    }
  }

  async killCommand(tileId: string, mountId: string, runId: string): Promise<void> {
    await invoke("pair_kill_command", { tileId, mountId, runId });
  }

  onCliRequest(tileId: string, handler: (req: PairCliRequest) => Promise<unknown>): () => void {
    return subscribe<Tagged<PairCliRequest>>(PAIR_CLI_EVENT, (p) => {
      // pair.switch is the app's, not the tile's (ADR 053).
      if (p.tileId !== tileId || p.cmd === SWITCH_CMD) return;
      reply(p.requestId, handler({ requestId: p.requestId, cmd: p.cmd, params: p.params ?? {} }));
    });
  }

  async release(tileId: string): Promise<string | null> {
    return (await invoke<string | null>("pair_release", { tileId })) ?? null;
  }

  onSwitchRequest(handler: (req: PairSwitchRequest) => Promise<unknown>): () => void {
    return subscribe<Tagged<PairCliRequest>>(PAIR_CLI_EVENT, (p) => {
      if (p.cmd !== SWITCH_CMD && p.cmd !== MODE_CMD) return;
      const to = p.params?.to === "copilot" ? "copilot" : "pair";
      const force = p.params?.force === true || p.params?.force === "true";
      const mode = p.cmd === MODE_CMD ? (p.params?.mode as PairSwitchRequest["mode"]) : undefined;
      reply(p.requestId, handler({ requestId: p.requestId, tileId: p.tileId, to, ...(mode ? { mode } : {}), ...(force ? { force } : {}) }));
    });
  }
}

const SWITCH_CMD = "pair.switch";
/** `ws.mode` (ADR 064) rides the same relay: the app switches the workstream's main tile. */
const MODE_CMD = "ws.mode";

/** Sends a CLI request's answer back to the waiting command. */
function reply(requestId: string, answer: Promise<unknown>): void {
  void answer.then(
    (data) => invoke("pair_cli_reply", { requestId, ok: true, data, error: null, code: null }),
    (e: unknown) => {
      // The refusal's code travels on its own, so the CLI reports it as the structured code.
      const code = (e as { code?: string })?.code ?? null;
      const message = e instanceof Error ? e.message : String(e);
      return invoke("pair_cli_reply", { requestId, ok: false, data: null, error: message, code });
    },
  );
}
