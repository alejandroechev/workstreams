// Navigator input routing for Pair Pilot (ADR 051), from the PairPilot prototype.
/**
 * Routes navigator utterances according to what the driver agent is doing:
 *
 * - asking   (ask_navigator waiting)  → the utterance is the answer
 * - tool     (paced tool in progress) → interrupt the tool with the utterance
 * - idle     (no turn running)        → send as a new prompt
 * - thinking (turn running, no tool)  → queue; delivered as the INTERRUPTED result of the
 *                                        next paced tool call, or sent when the turn ends
 */
export type RouterState = "idle" | "thinking" | "tool" | "asking";

export type RouteOutcome = "answered" | "interrupted" | "sent" | "queued";

export interface Interruptible {
  interrupt(utterance: string): void;
}

export interface RouterDeps {
  sendPrompt(text: string): void;
}

export class InterruptRouter {
  private _state: RouterState = "idle";
  private activeTool: Interruptible | undefined;
  private askResolver: ((answer: string) => void) | undefined;
  private queue: string[] = [];

  constructor(private readonly deps: RouterDeps) {}

  get state(): RouterState {
    return this._state;
  }

  get queued(): readonly string[] {
    return this.queue;
  }

  turnStarted(): void {
    if (this._state === "idle") this._state = "thinking";
  }

  /** Call when the agent's turn finishes (session idle). Flushes queued utterances. */
  turnEnded(): void {
    this.activeTool = undefined;
    this.askResolver = undefined;
    this._state = "idle";
    const pending = this.takeQueued();
    if (pending !== undefined) this.dispatchPrompt(pending);
  }

  /**
   * Register a paced tool as active. If utterances were queued while the agent was
   * thinking, the tool must not start: the queued text is returned so the caller can
   * resolve the tool with an INTERRUPTED result.
   */
  beginTool(tool: Interruptible): string | undefined {
    const pending = this.takeQueued();
    if (pending !== undefined) return pending;
    this.activeTool = tool;
    this._state = "tool";
    return undefined;
  }

  endTool(tool: Interruptible): void {
    if (this.activeTool !== tool) return;
    this.activeTool = undefined;
    if (this._state === "tool") this._state = "thinking";
  }

  /** Wait for the navigator's next utterance (ask_navigator). */
  waitForAnswer(): Promise<string> {
    const pending = this.takeQueued();
    if (pending !== undefined) return Promise.resolve(pending);
    this._state = "asking";
    return new Promise<string>((resolve) => {
      this.askResolver = (answer) => {
        this.askResolver = undefined;
        this._state = "thinking";
        resolve(answer);
      };
    });
  }

  onUtterance(text: string): RouteOutcome {
    const t = text.trim();
    switch (this._state) {
      case "asking":
        this.askResolver?.(t);
        return "answered";
      case "tool":
        this.activeTool?.interrupt(t);
        return "interrupted";
      case "idle":
        this.dispatchPrompt(t);
        return "sent";
      case "thinking":
        this.queue.push(t);
        return "queued";
    }
  }

  /** Abort: cancel any waiting ask and drop queued utterances. */
  reset(): string[] {
    const dropped = this.queue;
    this.queue = [];
    this.askResolver?.("");
    this.askResolver = undefined;
    this.activeTool = undefined;
    this._state = "idle";
    return dropped;
  }

  private takeQueued(): string | undefined {
    if (this.queue.length === 0) return undefined;
    const text = this.queue.join(" ");
    this.queue = [];
    return text;
  }

  private dispatchPrompt(text: string): void {
    this._state = "thinking";
    this.deps.sendPrompt(text);
  }
}
