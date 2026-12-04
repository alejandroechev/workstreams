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
