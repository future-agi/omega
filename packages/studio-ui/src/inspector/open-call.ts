// A request to show one call of a turn in its step's view: one concern. Timing's "Try this call", a story row's nested
// model call and a tool's card on the map ask for a call; the page then opens that step (the route names the run and the node, never a call
// id: calm rule 9), and the step view takes the request when it shows that run's node: it opens Try this call on the
// call, or scrolls its list to it. A request is taken once; a newer one replaces an older one.

import { useSyncExternalStore } from "react";

export interface OpenCallRequest {
  readonly runId: string;
  readonly nodeId: string;
  readonly callId: string;
  /** Open Try this call on it (Timing's action); otherwise the call is shown in the step's list. */
  readonly tryIt: boolean;
}

let pending: OpenCallRequest | undefined;
const listeners = new Set<() => void>();

export function requestOpenCall(request: OpenCallRequest): void {
  pending = request;
  for (const listener of listeners) listener();
}

/** The request for this run's node, removed so it is acted on once; undefined when there is none for it. */
export function takeOpenCall(runId: string, nodeId: string): OpenCallRequest | undefined {
  if (pending === undefined || pending.runId !== runId || pending.nodeId !== nodeId) return undefined;
  const taken = pending;
  pending = undefined;
  return taken;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The pending request, re-read whenever one is made (a step view already open on the node takes it too). */
export function usePendingCall(): OpenCallRequest | undefined {
  return useSyncExternalStore(subscribe, () => pending, () => undefined);
}
