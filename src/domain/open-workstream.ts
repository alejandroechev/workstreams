/**
 * A tile asking the app to open another workstream (a feature run's child
 * workstream, ADR 049), as a window CustomEvent like the other tile-to-app
 * messages: tiles hold no handle on the app.
 */
export const OPEN_WORKSTREAM_EVENT = "ws-open-workstream";

export function requestOpenWorkstream(workstreamId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_WORKSTREAM_EVENT, { detail: { workstreamId } }));
}

export function onOpenWorkstream(handler: (workstreamId: string) => void): () => void {
  const listener = (event: Event) => {
    const id = (event as CustomEvent<{ workstreamId?: string }>).detail?.workstreamId;
    if (id) handler(id);
  };
  window.addEventListener(OPEN_WORKSTREAM_EVENT, listener);
  return () => window.removeEventListener(OPEN_WORKSTREAM_EVENT, listener);
}

/**
 * An Inbox item about a feature run ends with `(feature-run:<id>)` (ADR 049):
 * opening it focuses that run in the Plan tile.
 */
export const FOCUS_RUN_EVENT = "ws-focus-feature-run";

export function featureRunInBody(body: string): string | null {
  return /\(feature-run:([A-Za-z0-9_-]+)\)\s*$/.exec(body)?.[1] ?? null;
}

// The Plan tile may mount only after its workstream opens: the request waits.
let pendingFocus: string | null = null;

export function requestFocusRun(runId: string): void {
  pendingFocus = runId;
  window.dispatchEvent(new CustomEvent(FOCUS_RUN_EVENT, { detail: { runId } }));
}

/** The waiting request when `owns` claims it; it is taken once. */
export function takeFocusRun(owns: (runId: string) => boolean): string | null {
  if (pendingFocus === null || !owns(pendingFocus)) return null;
  const id = pendingFocus;
  pendingFocus = null;
  return id;
}

export function onFocusRun(handler: (runId: string) => void): () => void {
  const listener = (event: Event) => {
    const id = (event as CustomEvent<{ runId?: string }>).detail?.runId;
    if (id) handler(id);
  };
  window.addEventListener(FOCUS_RUN_EVENT, listener);
  return () => window.removeEventListener(FOCUS_RUN_EVENT, listener);
}
