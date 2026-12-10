// One node's calls on the page: one concern. It reads the node's Calls list, and while the run executes it follows
// the run's stream from where that list ends: the text a model of this node streams is shown as it arrives (live
// tokens), and each call event of the node reads the list again. Once the run stops, the list is read once more.

import { useEffect, useRef, useState } from "react";
import {
  getRunCalls, STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_MODEL_DELTA_EVENT_KIND, type StudioModelDelta, type StudioNodeCalls
} from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";

export interface NodeCallsState {
  readonly calls: StudioNodeCalls | undefined;
  /** A model call of this node streaming right now: its model, turn and the text so far. */
  readonly live: StudioNodeCalls["streaming"];
  readonly problem: string | undefined;
  /** Model calls nested under this node (an agent-as-tool child, a team member) streaming right now, one per child. Absent: none. */
  readonly nested?: readonly NestedLive[];
}

/** A nested model call streaming: where it runs below the node (its last segment, `tool:<id>` or `member:<id>`, names it), its model, turn and text so far. */
export interface NestedLive { readonly ns: readonly string[]; readonly model: string; readonly turn: number; readonly text: string }

const REREAD_MS = 60;

/** `follow`: the run is executing, so its stream has more to say. `changed`: anything that means read again. */
export function useNodeCalls(runId: string, nodeId: string, follow: boolean, changed: string, ns: readonly string[] = NO_NAMESPACE): NodeCallsState {
  const { connection, epoch } = useConnection();
  const [calls, setCalls] = useState<StudioNodeCalls | undefined>();
  const [live, setLive] = useState<StudioNodeCalls["streaming"]>(null);
  const [nested, setNested] = useState<readonly NestedLive[]>(NO_NESTED);
  const [problem, setProblem] = useState<string | undefined>();
  const nsKey = JSON.stringify(ns);
  const latest = useRef<{ runId: string; nodeId: string }>({ runId, nodeId });
  latest.current = { runId, nodeId };

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let following = false;
    const read = async (): Promise<StudioNodeCalls | undefined> => {
      try {
        const list = await connection.call((api) => getRunCalls(api, runId, nodeId));
        if (controller.signal.aborted || latest.current.runId !== runId || latest.current.nodeId !== nodeId) return undefined;
        setCalls(list);
        setProblem(undefined);
        // While the stream is followed, its deltas are the live text; otherwise the list's own.
        if (!following) setLive(list.streaming);
        return list;
      } catch (error) {
        if (!controller.signal.aborted) setProblem(error instanceof Error ? error.message : String(error));
        return undefined;
      }
    };
    const reread = () => { clearTimeout(timer); timer = setTimeout(() => { void read(); }, REREAD_MS); };
    void (async () => {
      const first = await read();
      if (first === undefined || !follow || controller.signal.aborted) return;
      following = true;
      setLive(first.streaming);
      const stream = connection.api.streamRun(runId, {
        lastEventId: String(first.throughSeq),
        signal: controller.signal,
        onFrame: (frame) => {
          let data: { kind?: unknown; nodeId?: unknown; metadata?: { modelDelta?: StudioModelDelta; toolCall?: { callId?: unknown } } };
          try { data = JSON.parse(frame.data) as typeof data; } catch { return; }
          if (data.nodeId !== nodeId) return;
          const kind = typeof data.kind === "string" ? data.kind : frame.event;
          if (kind === STUDIO_MODEL_DELTA_EVENT_KIND && data.metadata?.modelDelta !== undefined) {
            const delta = data.metadata.modelDelta;
            setLive((current) => liveAfterDelta(current, delta, ns));
            setNested((current) => nestedAfterDelta(current, delta, ns));
          } else if (kind === STUDIO_MODEL_CALL_EVENT_KIND) {
            setLive(null);
            setNested(NO_NESTED);
            reread();
          } else if (kind.startsWith("studio.tool.")) {
            if (kind === "studio.tool.finished") setNested((current) => nestedAfterTool(current, data.metadata?.toolCall?.callId));
            reread();
          }
        }
      });
      try { await stream.done; } catch (error) { if (!controller.signal.aborted) connection.report(error); }
      if (controller.signal.aborted) return;
      following = false;
      setLive(null);
      setNested(NO_NESTED);
      void read();
    })();
    // Leaving the page (a reload, a close) ends the stream at once, as the page's other streams do.
    const leave = () => controller.abort();
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); controller.abort(); clearTimeout(timer); };
  }, [connection, epoch, runId, nodeId, follow, changed, nsKey]);

  return { calls: calls?.runId === runId && calls.nodeId === nodeId ? calls : undefined, live, problem, nested };
}

const NO_NAMESPACE: readonly string[] = [];

/** The live text after one delta: the delta's when it is of the node's namespace (none or `[]` is the top level), else unchanged. */
export function liveAfterDelta(current: StudioNodeCalls["streaming"], delta: StudioModelDelta, ns: readonly string[]): StudioNodeCalls["streaming"] {
  const own = delta.ns ?? NO_NAMESPACE;
  if (own.length !== ns.length || own.some((segment, index) => segment !== ns[index])) return current;
  return current !== null && current.turn === delta.turn && current.model === delta.model
    ? { ...current, text: current.text + delta.text }
    : { model: delta.model, turn: delta.turn, text: delta.text };
}

const NO_NESTED: readonly NestedLive[] = [];

/**
 * The nested live streams after one delta: a delta whose namespace extends the node's (the node's own, then more
 * segments) adds to the stream of those further segments; any other delta leaves them as they are. A child whose
 * turn or model changed starts its text again.
 */
export function nestedAfterDelta(current: readonly NestedLive[], delta: StudioModelDelta, ns: readonly string[]): readonly NestedLive[] {
  const own = delta.ns ?? NO_NAMESPACE;
  if (own.length <= ns.length || ns.some((segment, index) => segment !== own[index])) return current;
  const below = own.slice(ns.length);
  const at = current.findIndex((item) => item.ns.length === below.length && item.ns.every((segment, index) => segment === below[index]));
  if (at < 0) return [...current, { ns: below, model: delta.model, turn: delta.turn, text: delta.text }];
  const item = current[at]!;
  const next = item.turn === delta.turn && item.model === delta.model ? { ...item, text: item.text + delta.text } : { ns: below, model: delta.model, turn: delta.turn, text: delta.text };
  return current.map((row, index) => (index === at ? next : row));
}

/** The nested streams once a tool call of the node has finished: the ones that ran under that call are done. */
export function nestedAfterTool(current: readonly NestedLive[], callId: unknown): readonly NestedLive[] {
  if (typeof callId !== "string") return current;
  const rest = current.filter((item) => item.ns[0] !== `tool:${callId}`);
  return rest.length === current.length ? current : rest;
}
