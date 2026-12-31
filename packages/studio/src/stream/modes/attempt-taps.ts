// What Studio adds to one execution attempt's event stream: one concern. Around the runner's own events it puts,
// in order, (1) the content lane's text on each model delta, (2) nested graphs' events (`studio.subgraph`) and
// (3) data the graph's code sends with `emitStudioCustom` (`studio.custom`); the app's trace sink is tapped for
// delegations (`studio.handoff`), subagent sessions (`studio.subagent`) and the agent runs a tool step starts
// (`studio.agent_run`). All of them go through the attempt's
// own `onEvent`, one at a time, so the durable log keeps them in the order they happened. The taps need the app's
// runtime, so they work where the code runs: in the worker (or in process), never on a worker's remote app.

import { AsyncLocalStorage } from "node:async_hooks";
import { currentStreamWriterScope, type AgentWorkflowStreamEvent, type AgentWorkflowStreamEventHandler, type JsonObject, type JsonValue, type OmegaRuntime } from "@omega/core";
import { installStudioCustomHook, STUDIO_CUSTOM_EVENT_KIND, STUDIO_SUBGRAPH_EVENT_KIND } from "@omega/studio-protocol";
import { tapStudioContentLane, takeStudioContent } from "./content-lane.js";
import { studioRunNamespace, tapStudioSubgraphs, trackStudioRun } from "./subgraph-tap.js";
import { tapStudioHandoffs } from "../../handoffs/delegation-tap.js";
import { tapStudioSubagents } from "../../subagents/subagent-tap.js";
import { tapStudioAgentRuns } from "../../runs/agent-run-tap.js";
import { tapStudioRunSteers } from "../../runs/steer-tap.js";

const MAX_CUSTOM_NAME = 200;

/** The step a Studio event belongs to: the run totals and the trace tree place a model call by it. */
export interface StudioEventStep { readonly nodeId: string; readonly nodeKind: string }
interface CustomTarget { emit(name: string, data: JsonValue): boolean; studio?(kind: string, metadata: JsonObject, step?: StudioEventStep): boolean; readonly contentLane?: boolean }
const customTargets = new AsyncLocalStorage<CustomTarget>();
installStudioCustomHook((name, data) => customTargets.getStore()?.emit(name, data) ?? false);

/**
 * Stores one of Studio's own events (`studio.*`, its metadata a JSON object) in the log of the attempt executing this
 * code, in order with the runner's; it shows in the `events` and `debug` modes. False outside an attempt.
 */
export function emitStudioRunEvent(kind: string, metadata: JsonObject, step?: StudioEventStep): boolean {
  return customTargets.getStore()?.studio?.(kind, metadata, step) ?? false;
}

/** Whether the attempt executing this code keeps model content with its events (the content lane); on outside one. */
export function studioContentLaneOn(): boolean {
  return customTargets.getStore()?.contentLane ?? true;
}

export interface StudioAttemptTapOptions {
  /** The runtime the attempt's code runs on (undefined on a worker's remote app: the worker taps it there). */
  readonly runtime: Pick<OmegaRuntime, "run" | "trace"> | undefined;
  readonly onEvent: AgentWorkflowStreamEventHandler;
  /** Attach model text to its events (default on; `omega dev --content-lane=off` turns it off). */
  readonly contentLane: boolean;
}

/** Runs `body` with the taps on; `body` receives the `onEvent` the runner must use. */
export async function runWithStudioTaps<T>(options: StudioAttemptTapOptions, body: (onEvent: AgentWorkflowStreamEventHandler) => Promise<T>): Promise<T> {
  if (options.runtime !== undefined) {
    tapStudioContentLane(options.runtime);
    tapStudioSubgraphs(options.runtime.trace);
    tapStudioHandoffs(options.runtime.trace, emitStudioRunEvent);
    tapStudioSubagents(options.runtime.trace, emitStudioRunEvent);
    tapStudioAgentRuns(options.runtime.trace, emitStudioRunEvent);
    tapStudioRunSteers(options.runtime.trace, emitStudioRunEvent);
  }
  let order: Promise<unknown> = Promise.resolve();
  let started: Pick<AgentWorkflowStreamEvent, "workflowId" | "workflowRunId" | "traceId"> | undefined;
  let untrack: (() => void) | undefined;
  // Every event, the runner's and Studio's, passes here in turn; a failure fails only the one who awaits it.
  const inOrder = (event: AgentWorkflowStreamEvent): Promise<void> => {
    const next = order.then(() => options.onEvent(event));
    order = next.catch(() => undefined);
    return next;
  };
  const studioEvent = (kind: string, metadata: JsonObject): AgentWorkflowStreamEvent | undefined => started === undefined ? undefined
    : { kind: kind as AgentWorkflowStreamEvent["kind"], timestamp: new Date().toISOString(), ...started, metadata };
  const onEvent: AgentWorkflowStreamEventHandler = (event) => {
    if (started === undefined && event.kind === "workflow.started") {
      started = { workflowId: event.workflowId, workflowRunId: event.workflowRunId, traceId: event.traceId };
      untrack = trackStudioRun(event.workflowRunId, {
        contentLane: options.contentLane,
        emit: async (ns, nested) => {
          const studio = studioEvent(STUDIO_SUBGRAPH_EVENT_KIND, { ns: [...ns], event: nested });
          if (studio !== undefined) await inOrder(studio);
        }
      });
    }
    return inOrder(options.contentLane ? withContent(event) : event);
  };
  const custom: CustomTarget = {
    contentLane: options.contentLane,
    emit: (name, data) => {
      if (typeof name !== "string" || name.trim() === "" || name.length > MAX_CUSTOM_NAME) return false;
      let copy: JsonValue;
      try { copy = JSON.parse(JSON.stringify(data ?? null)) as JsonValue; } catch { return false; }
      // The node that wrote it, when the host named one (`withStreamWriterScope`): its graph is the frame's namespace, the
      // one its run's subgraph frames have when Studio tracks the run (a map item's `fan[2]`), else the scope's path.
      const scope = currentStreamWriterScope();
      const tracked = scope?.workflowRunId === undefined ? undefined : studioRunNamespace(scope.workflowRunId);
      const event = studioEvent(STUDIO_CUSTOM_EVENT_KIND, { name, data: copy, ...(scope === undefined ? {} : { ns: [...(tracked ?? scope.path)], nodeId: scope.nodeId }) });
      if (event === undefined) return false;
      void inOrder(event).catch(() => undefined);
      return true;
    },
    studio: (kind, metadata, step) => {
      if (!kind.startsWith("studio.")) return false;
      const event = studioEvent(kind, metadata);
      if (event === undefined) return false;
      void inOrder(step === undefined ? event : { ...event, ...step } as AgentWorkflowStreamEvent).catch(() => undefined);
      return true;
    }
  };
  try { return await customTargets.run(custom, () => body(onEvent)); }
  finally {
    untrack?.();
    await order;
  }
}

// A top-level model delta: its text from the lane, unless an earlier hop (the worker) already attached it.
function withContent(event: AgentWorkflowStreamEvent): AgentWorkflowStreamEvent {
  const stream = event.modelStream;
  if (event.kind !== "workflow.model.stream" || stream === undefined || stream.kind !== "model.stream.delta" || stream.text !== undefined) return event;
  const text = takeStudioContent(event.runtimeRunId, event.turn, event.path);
  return text === undefined ? event : { ...event, modelStream: { ...stream, text } };
}
