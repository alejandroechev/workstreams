import { useCallback, useEffect, useState } from "react";
import type { Backend } from "../backend/types";
import type { PrInboxSnapshot, PrWatchMode } from "../domain/pr-inbox";
import type { BranchScope, PipelineMode } from "../domain/pipeline-inbox";
import type { TriageSetting } from "../domain/pipeline-triage";

export function usePrInbox(backend: Backend) {
  const [snapshot, setSnapshot] = useState<PrInboxSnapshot>({ items: [], repos: [], mutes: [] });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const next = await backend.getPrInbox();
        if (!disposed) {
          setSnapshot(next);
          setError(null);
        }
      } catch (failure) {
        if (!disposed) setError(String(failure instanceof Error ? failure.message : failure));
      } finally {
        if (!disposed) {
          setLoading(false);
          // Local SQLite snapshots only. The native worker polls ADO every two minutes.
          timer = setTimeout(read, 5000);
        }
      }
    };
    void read();
    return () => { disposed = true; clearTimeout(timer); };
  }, [backend, revision]);

  const configure = useCallback(async (projectId: string, mode: PrWatchMode) => {
    await backend.configurePrInbox(projectId, mode);
    setRevision((value) => value + 1);
  }, [backend]);

  const setRead = useCallback(async (id: string, isRead: boolean) => {
    await backend.setPrInboxRead(id, isRead);
    setRevision((value) => value + 1);
  }, [backend]);

  const mute = useCallback(async (id: string) => {
    await backend.mutePrInboxEvent(id);
    setRevision((value) => value + 1);
  }, [backend]);

  const resetMutes = useCallback(async () => {
    const cleared = await backend.resetPrInboxMutes();
    setRevision((value) => value + 1);
    return cleared;
  }, [backend]);

  // Pipelines (ADR 038). Adding asks ADO, so it can take a moment and can fail.
  const addPipeline = useCallback(async (url: string, mode?: PipelineMode) => {
    const added = await backend.addPipelineWatch(url, mode);
    setRevision((value) => value + 1);
    return added;
  }, [backend]);

  const setPipelineMode = useCallback(async (id: string, mode: PipelineMode, schedule?: string | null) => {
    await backend.setPipelineWatchMode(id, mode, schedule);
    setRevision((value) => value + 1);
  }, [backend]);

  const setPipelineBranches = useCallback(async (id: string, branches: BranchScope) => {
    await backend.setPipelineWatchBranches(id, branches);
    setRevision((value) => value + 1);
  }, [backend]);

  const setPipelineRepo = useCallback(async (id: string, repo: string) => {
    await backend.setPipelineWatchRepo(id, repo);
    setRevision((value) => value + 1);
  }, [backend]);

  /** Whether a Failure-report pipeline's due reports are triaged first (ADR 047). */
  const setPipelineTriage = useCallback(async (id: string, value: TriageSetting) => {
    await backend.setPipelineTriage(id, value);
    setRevision((n) => n + 1);
  }, [backend]);

  /** The cap on automatic triages per rolling 24 hours. */
  const setTriageCap = useCallback(async (value: number) => {
    await backend.setPipelineTriageCap(value);
    setRevision((n) => n + 1);
  }, [backend]);

  /** Mute all (ADR 045): on until turned off or until `until`, or off. */
  const setMute = useCallback(async (muted: boolean, until?: string | null) => {
    await backend.setInboxMute(muted, until);
    setRevision((value) => value + 1);
  }, [backend]);

  /** A Failure-report pipeline's own schedule (ADR 047). */
  const setPipelineSchedule = useCallback(async (id: string, schedule: string) => {
    await backend.setPipelineReportSchedule(id, schedule);
    setRevision((value) => value + 1);
  }, [backend]);

  const removePipeline = useCallback(async (id: string) => {
    await backend.removePipelineWatch(id);
    setRevision((value) => value + 1);
  }, [backend]);

  /** Triage now (ADR 047): a run, a report or a pipeline, headless; read state is left alone. */
  const triageNow = useCallback(async (source: string) => {
    const id = await backend.triagePipelineNow(source);
    setRevision((value) => value + 1);
    return id;
  }, [backend]);

  /** Re-reads now, e.g. when an agent posted a message (ADR 041). */
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  return { snapshot, error, loading, refresh, configure, setRead, mute, resetMutes, addPipeline, setPipelineMode, setPipelineBranches, setPipelineRepo, setPipelineTriage, setTriageCap, setPipelineSchedule, setMute, removePipeline, triageNow };
}
