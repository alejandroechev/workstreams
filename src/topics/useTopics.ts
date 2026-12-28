import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { TopicsPort } from "../backend/topics-port";
import { asksToSend, waitReasons, type AgentAsk, type AgentState } from "../domain/start-workstream";
import type { Tag, Topic } from "../domain/topics";
import { errorText } from "./ui";

/** Topics and tags, reloaded when an agent or the app changes them. */
export function useTopics(port: TopicsPort): { topics: Topic[]; tags: Tag[]; refresh: () => Promise<void> } {
  const [topics, setTopics] = useState<Topic[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      const [nextTopics, nextTags] = await Promise.all([port.list(), port.listTags()]);
      // An older answer arriving late must not undo a newer one.
      if (request !== latest.current) return;
      setTopics(nextTopics);
      setTags(nextTags);
    } catch (error) {
      console.error("Failed to load topics:", error);
    }
  }, [port]);
  useEffect(() => {
    void refresh();
    const unlisten = listen<{ entity?: string }>("state-changed", (event) => {
      if (event.payload?.entity === "topic" || event.payload?.entity === "workstream") void refresh();
    });
    return () => { void unlisten.then((dispose) => dispose()).catch(() => {}); };
  }, [refresh]);
  return { topics, tags, refresh };
}

export interface AskDelivery {
  stateOf(ask: AgentAsk): Promise<AgentState>;
  /**
   * Types the ask into its running session, marking it. When the agent or you
   * got busy meanwhile it does nothing, and is called again later.
   */
  type(ask: AgentAsk): Promise<void>;
  /** Starts the stopped session with the ask as its first message, if it still is stopped. */
  startWith(ask: AgentAsk): Promise<void>;
}

const CHECK_EVERY_MS = 2500;

/**
 * What is under way with agents, and the delivery of what waits for them: an
 * ask goes out when its agent is between turns and you aren't typing to it.
 */
export function useAgentAsks(port: TopicsPort, delivery: AskDelivery): { asks: AgentAsk[]; reasons: Record<string, string>; refresh: () => Promise<void> } {
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [asks, setAsks] = useState<AgentAsk[]>([]);
  const refresh = useCallback(async () => {
    try {
      setAsks(await port.listAsks());
    } catch (error) {
      console.error("Failed to load requests to agents:", error);
    }
  }, [port]);
  useEffect(() => {
    void refresh();
    const stops = [listen("agent-asks", () => void refresh()), listen<{ entity?: string }>("state-changed", (e) => { if (e.payload?.entity === "ask" || e.payload?.entity === "workstream") void refresh(); })];
    return () => { for (const stop of stops) void stop.then((dispose) => dispose()).catch(() => {}); };
  }, [refresh]);

  const deliveryRef = useRef(delivery);
  useEffect(() => { deliveryRef.current = delivery; });
  const sending = useRef(false);
  const waiting = asks.some((a) => a.status === "waiting");
  useEffect(() => {
    if (!waiting) return;
    const deliver = async () => {
      if (sending.current) return;
      sending.current = true;
      try {
        const current = await port.listAsks();
        const states = new Map<string, AgentState>();
        for (const ask of current) if (ask.status === "waiting") states.set(ask.id, await deliveryRef.current.stateOf(ask));
        const stateOf = (a: AgentAsk) => states.get(a.id) ?? "busy";
        const next = waitReasons(current, stateOf);
        setReasons((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next));
        for (const ask of asksToSend(current, stateOf)) {
          try {
            if (states.get(ask.id) === "stopped") await deliveryRef.current.startWith(ask);
            else await deliveryRef.current.type(ask);
          } catch (error) {
            // Said on its own row; the others still go out.
            await port.failAsk(ask.id, errorText(error));
          }
        }
        await refresh();
      } catch (error) {
        console.error("Couldn't ask the agent:", error);
      } finally {
        sending.current = false;
      }
    };
    void deliver();
    const timer = setInterval(() => void deliver(), CHECK_EVERY_MS);
    return () => clearInterval(timer);
  }, [waiting, port, refresh]);
  return { asks, reasons, refresh };
}
