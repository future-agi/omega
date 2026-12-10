// Studio's content lane controls call content and reviewer notes. On `local`, Studio keeps call content
// in its local store and shows it in Calls. On `off`, `contentLaneEvent` drops model deltas and removes content
// from call events; the reviewer note mask applies to display events, traces and run read models. The raw run
// state used to execute, resume or continue a workflow is separate from these projections.

import type { AgentWorkflowStreamEvent } from "@omega/core";
import {
  STUDIO_CONTENT_LANES, STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_MODEL_DELTA_EVENT_KIND, isStudioToolCallEventKind, type StudioContentLane
} from "@omega/studio-protocol";

export const DEFAULT_STUDIO_CONTENT_LANE: StudioContentLane = "local";

/** `--content-lane <local|off>`. */
export function parseStudioContentLane(value: string): StudioContentLane {
  if (!(STUDIO_CONTENT_LANES as readonly string[]).includes(value)) {
    throw new Error(`--content-lane takes ${STUDIO_CONTENT_LANES.join(" or ")}; got ${JSON.stringify(value)}`);
  }
  return value as StudioContentLane;
}

/** The event as the lane keeps it; undefined when the lane keeps none of it (streamed text on `off`). */
export function contentLaneEvent(event: AgentWorkflowStreamEvent, lane: StudioContentLane): AgentWorkflowStreamEvent | undefined {
  if (lane === "local") return event;
  const kind = event.kind as string;
  if (kind === STUDIO_MODEL_DELTA_EVENT_KIND) return undefined;
  const metadata = event.metadata as Record<string, unknown> | undefined;
  if (kind === STUDIO_MODEL_CALL_EVENT_KIND && isRecord(metadata?.modelCall)) {
    return { ...event, metadata: { ...metadata, modelCall: { ...metadata.modelCall, content: null } } } as AgentWorkflowStreamEvent;
  }
  if (isStudioToolCallEventKind(kind) && isRecord(metadata?.toolCall)) {
    // Spreading copies only own fields without reading inherited content or its getters.
    const kept = { ...metadata.toolCall };
    delete kept.arguments;
    delete kept.result;
    return { ...event, metadata: { ...metadata, toolCall: kept } } as AgentWorkflowStreamEvent;
  }
  return event;
}

/** Asked runs keep display evidence only; their terminal output is not resumable state. */
export function askedRunLaneEvent(event: AgentWorkflowStreamEvent, lane: StudioContentLane): AgentWorkflowStreamEvent | undefined {
  const kept = contentLaneEvent(event, lane);
  if (kept === undefined || lane === "local" || kept.step === undefined) return kept;
  const { output: _output, ...step } = kept.step;
  return { ...kept, step };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
