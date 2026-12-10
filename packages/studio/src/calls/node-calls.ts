// One node's Calls list: one concern, pure. A run's recorded events (its event log, in seq order) folded into the
// node's model and tool calls in the order they began, plus the text a model call of the node is streaming now. A
// tool call a person must decide on has no events until it runs, so its pending interrupt stands for it (`waiting`).
// A call that asked first and was approved keeps who approved it (`approval`, from its start or its end). An
// ask_agent or ask_agent_result call keeps how its ask went (`ask`, from its end); an ask_agent call keeps how long
// it waits and the ask limit (`askWait`, from its start). An open ask that a later ask_agent_result call collected
// (that call's end carries `collects`) shows as collected: `ask.collectedBy` names that call, and `open` is false. The
// collection evidence is gathered before folding call rows, so the order of the two calls' events does not matter.

import type { JsonObject, JsonValue } from "@omega/core";
import {
  STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_MODEL_DELTA_EVENT_KIND, type StudioModelCall,
  type StudioModelDelta, type StudioNodeCall, type StudioNodeCalls, type StudioNodeToolCall, type StudioToolCall
} from "@omega/studio-protocol";
import { askIdOf, askSettlements, scopedToolCallKey, settledAskCall, type StudioAskCollections } from "./ask-collections.js";

export interface LoggedEvent {
  readonly seq: number;
  readonly event: JsonObject;
}

/** A tool call that waits for a person: the pending `tool` interrupt of the node. */
export interface WaitingToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly tag: StudioNodeToolCall["tag"];
  readonly since: string;
  /** Null when the lane keeps no content. */
  readonly arguments: JsonObject | null;
}

type PendingAskedRun = { readonly id: string; readonly agentId: string };

export function foldNodeCalls(
  events: readonly LoggedEvent[], nodeId: string, waiting: readonly WaitingToolCall[], askHistory?: StudioAskCollections,
  askedRunIds?: ReadonlyMap<number, string>, pendingAsks?: ReadonlyMap<number, PendingAskedRun>, includeAskId = false
): Pick<StudioNodeCalls, "calls" | "streaming" | "throughSeq"> {
  const calls: StudioNodeCall[] = [];
  const tools = new Map<string, { index: number; call: StudioNodeToolCall }>();
  const toolIds = new Set<string>();
  const settlements = askSettlements(events.map(({ event }) => event), askHistory);
  let streaming: StudioNodeCalls["streaming"] = null;
  let throughSeq = 0;
  const setTool = (index: number, call: StudioNodeToolCall) => {
    const row = calls[index]!;
    calls[index] = { kind: "tool", seq: row.seq, at: row.at, call };
  };
  for (const { seq, event } of events) {
    throughSeq = Math.max(throughSeq, seq);
    if (event.nodeId !== nodeId) continue;
    const kind = String(event.kind);
    const at = typeof event.timestamp === "string" ? event.timestamp : "";
    const metadata = (event.metadata ?? {}) as Record<string, unknown>;
    if (kind === STUDIO_MODEL_DELTA_EVENT_KIND) {
      const delta = metadata.modelDelta as StudioModelDelta | undefined;
      // A forwarded child's text (an agent-as-tool child, a team member) is no text of this node's own model call.
      if (delta === undefined || delta.ns?.some((segment) => segment.startsWith("tool:") || segment.startsWith("member:")) === true) continue;
      const before = streaming as StudioNodeCalls["streaming"];
      const same = before !== null && before.turn === delta.turn && before.model === delta.model;
      streaming = { model: delta.model, turn: delta.turn, text: same ? before.text + delta.text : delta.text };
    } else if (kind === STUDIO_MODEL_CALL_EVENT_KIND) {
      const call = metadata.modelCall as StudioModelCall | undefined;
      if (call === undefined) continue;
      streaming = null;
      calls.push({ kind: "model", seq, at: call.startedAt ?? at, call });
    } else if (kind.startsWith("studio.tool.")) {
      const call = metadata.toolCall as StudioToolCall | undefined;
      if (call === undefined) continue;
      const key = scopedToolCallKey(event, call.callId);
      const known = tools.get(key);
      if (kind === "studio.tool.started") {
        const row = startedToolRow(call, at, pendingAsks?.get(seq));
        toolIds.add(call.callId);
        tools.set(key, { index: calls.length, call: row });
        calls.push({ kind: "tool", seq, at, call: row });
      } else if (kind === "studio.tool.progress" && known !== undefined && call.progress !== undefined) {
        known.call = { ...known.call, progress: [...known.call.progress, call.progress] };
        setTool(known.index, known.call);
      } else if (kind === "studio.tool.finished") {
        const ended = settledAskCall(endedToolRow(known?.call ?? startedToolRow(call, at), call, askedRunIds?.get(seq), includeAskId), settlements.get(event));
        if (known === undefined) {
          toolIds.add(call.callId);
          tools.set(key, { index: calls.length, call: ended });
          calls.push({ kind: "tool", seq, at, call: ended });
        } else { known.call = ended; setTool(known.index, ended); }
      }
    }
  }
  for (const item of waiting) {
    if (toolIds.has(item.callId)) continue;
    // Right after the model call that asked for it.
    const planned = calls.findIndex((row) => row.kind === "model" && row.call.toolCalls.some((call) => call.id === item.callId));
    const row: StudioNodeCall = {
      kind: "tool", seq: planned >= 0 ? calls[planned]!.seq : throughSeq, at: item.since,
      call: {
        callId: item.callId, toolName: item.toolName, source: "model", tag: item.tag, status: "waiting", startedAt: null, durationMs: null,
        progress: [], error: null, arguments: item.arguments
      }
    };
    calls.splice(planned >= 0 ? planned + 1 : calls.length, 0, row);
  }
  return { calls, streaming, throughSeq };
}

/** A tool call as its `studio.tool.started` event begins it (running). */
export function startedToolRow(call: StudioToolCall, at: string, pending?: PendingAskedRun): StudioNodeToolCall {
  return {
    callId: call.callId, toolName: call.toolName, source: call.source, tag: call.tag, status: "running", startedAt: at, durationMs: null,
    progress: [], error: null, arguments: Object.hasOwn(call, "arguments") ? call.arguments ?? null : null, ...(call.approval === undefined ? {} : { approval: call.approval }),
    ...(call.askWait === undefined ? {} : { askWait: call.askWait }),
    ...(call.toolName === "ask_agent" && pending !== undefined ? { askedRunId: pending.id, askedAgentId: pending.agentId } : {})
  };
}

/** A tool call as its `studio.tool.finished` event ends it: how it went, its error, its result, who approved it and, for an ask, how the ask went. */
export function endedToolRow(row: StudioNodeToolCall, call: StudioToolCall, askedRunId?: string, includeAskId = false): StudioNodeToolCall {
  const status: StudioNodeToolCall["status"] = call.ran === false ? "not-run" : call.ok === true ? "succeeded" : "failed";
  const askId = includeAskId && status === "succeeded" && call.toolName === "ask_agent" && call.ask?.open === true && askIdOf(call.result) === undefined
    ? askIdOf(call) : undefined;
  const { askedRunId: _pendingRun, askedAgentId: _pendingAgent, ...started } = row;
  return {
    ...started,
    status,
    ...(call.ran === false ? { startedAt: null } : {}),
    durationMs: call.durationMs ?? null,
    error: call.error ?? null,
    ...(call.result === undefined ? {} : { result: call.result as JsonValue }),
    ...(call.approval === undefined ? {} : { approval: call.approval }),
    ...(call.ask === undefined ? {} : { ask: call.ask }),
    ...(askId === undefined ? {} : { askId }),
    ...(askedRunId === undefined ? {} : { askedRunId })
  };
}
