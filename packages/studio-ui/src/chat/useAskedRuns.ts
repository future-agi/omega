// The runs a running reply's open asks started, from the run view's `pendingAsks` (the run story reads the same record):
// the stream's events name the ask call but not the child run Steer posts to. Read while the reply runs and one of its
// ask_agent calls has no result, and read again when the set of calls changes or every few seconds.

import { useEffect, useState } from "react";
import type { StudioChatAgentMessage } from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";

const EVERY_MS = 3000;
export interface AskedRunOf { readonly runId: string; readonly agentId: string }

/** The asked run of each of the reply's waiting ask_agent calls, by call id; empty unless the reply runs. */
export function useAskedRuns(message: StudioChatAgentMessage): ReadonlyMap<string, AskedRunOf> {
  const context = useOptionalConnection();
  const [found, setFound] = useState<ReadonlyMap<string, AskedRunOf>>(new Map());
  const waiting = message.status === "running" && message.toolCalls.some((call) => call.name === "ask_agent" && call.ok === null);
  const key = message.toolCalls.map((call) => `${call.id}:${call.ok}`).join(",");
  const connection = context?.connection;
  const epoch = context?.epoch;
  useEffect(() => {
    if (!waiting || connection === undefined) return;
    let live = true;
    const read = (): void => {
      connection.call((api) => api.getRun(message.runId)).then((view) => {
        if (!live) return;
        const asks = (view.pendingAsks ?? []).flatMap((ask) => ask.runId === null || ask.agentId === null ? [] : [[ask.callId, { runId: ask.runId, agentId: ask.agentId }] as const]);
        setFound((before) => (before.size === asks.length && asks.every(([id, ask]) => before.get(id)?.runId === ask.runId) ? before : new Map(asks)));
      }, () => undefined);
    };
    read();
    const timer = setInterval(read, EVERY_MS);
    return () => { live = false; clearInterval(timer); };
  }, [connection, epoch, waiting, key, message.runId]);
  return waiting ? found : EMPTY;
}

const EMPTY: ReadonlyMap<string, AskedRunOf> = new Map();
