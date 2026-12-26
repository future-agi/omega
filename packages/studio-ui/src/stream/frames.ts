// A run stream frame as the page understands it: one concern. The server sends each runner event under its
// kind (`workflow.step.started`, ...), then `studio.replayed` once the stored part is done, and `studio.end`
// with the run's status when it stops. Anything else is ignored, never guessed at.

import { isStudioCancelledStep, isStudioInterruptedStep, type StudioCheckpoint, type StudioRunStatus, type StudioSseFrame } from "@omega/studio-protocol/client";

/**
 * A step's frames name the superstep it ran in (one execution of a node is its node and its superstep). An event made
 * without one (an older server's frame, or a test's) is a step of no known superstep, the same as an explicit undefined.
 */
export type RunStreamEvent =
  | { readonly kind: "step.started"; readonly nodeId: string; readonly superstep?: number | undefined }
  | { readonly kind: "step.finished"; readonly nodeId: string; readonly superstep?: number | undefined; readonly waiting: boolean }
  /** `cancelled`: the step failed because a cancel stopped it (its record carries the cancel's error). */
  | { readonly kind: "step.failed"; readonly nodeId: string; readonly superstep?: number | undefined; readonly cancelled: boolean; readonly interrupted?: boolean }
  | { readonly kind: "step.waiting"; readonly nodeId: string; readonly superstep?: number | undefined }
  | { readonly kind: "checkpointed"; readonly checkpoint: StudioCheckpoint }
  | { readonly kind: "replayed" }
  | { readonly kind: "end"; readonly status: StudioRunStatus }
  | { readonly kind: "ignored" };

const RUN_STATUSES: ReadonlySet<string> = new Set(["running", "succeeded", "failed", "waiting", "paused", "interrupted", "cancelled", "queued"]);

/**
 * The superstep an event names. Studio ran a graph of LangGraph's own process as one step, so every event of its nodes says 0
 * there: its own number of the step stands in the start's task, and the other events, which have none, name the node's latest run.
 */
function superstepOf(data: Record<string, unknown>): number | undefined {
  const metadata = data.metadata as { langgraphDebug?: unknown; langgraphTask?: { step?: unknown } } | undefined;
  const step = metadata?.langgraphDebug === true ? metadata.langgraphTask?.step : data.superstep;
  return typeof step === "number" && Number.isInteger(step) ? step : undefined;
}

/**
 * An event of such a graph as a whole, which Studio ran as one step called `agent`. It is no node of the graph, and one of
 * the nodes can have that name: a node's start names its task, its end says `graph_update`, and only the whole graph's
 * failure and wait carry LangGraph's own mark.
 */
function ofWholeGraph(kind: string, data: Record<string, unknown>): boolean {
  const metadata = data.metadata as { langgraphDebug?: unknown; langgraphNative?: unknown; langgraphTask?: unknown } | undefined;
  if (metadata?.langgraphDebug !== true) return false;
  if (kind === "workflow.step.started") return metadata.langgraphTask === undefined;
  if (kind === "workflow.step.finished") return (data.step as { output?: { event?: unknown } | null } | undefined)?.output?.event !== "graph_update";
  return (kind === "workflow.step.failed" || kind === "workflow.step.waiting") && metadata.langgraphNative === true;
}

export function parseRunFrame(frame: Pick<StudioSseFrame, "event" | "data">): RunStreamEvent {
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(frame.data) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "ignored" };
    data = parsed as Record<string, unknown>;
  } catch { return { kind: "ignored" }; }
  const kind = typeof data.kind === "string" ? data.kind : frame.event;
  const nodeId = typeof data.nodeId === "string" ? data.nodeId : undefined;
  const superstep = superstepOf(data);
  // The graph's start is a place on its map, and it is done once the graph runs.
  if (ofWholeGraph(kind, data)) return kind === "workflow.step.started" ? { kind: "step.finished", nodeId: "__start__", superstep: -1, waiting: false } : { kind: "ignored" };
  switch (kind) {
    case "workflow.step.started": return nodeId === undefined ? { kind: "ignored" } : { kind: "step.started", nodeId, superstep };
    case "workflow.step.finished": {
      const step = data.step as { status?: string } | undefined;
      return nodeId === undefined ? { kind: "ignored" } : { kind: "step.finished", nodeId, superstep, waiting: step?.status === "waiting" };
    }
    case "workflow.step.failed": {
      const step = data.step as { status?: unknown; error?: unknown } | undefined;
      const cancelled = isStudioCancelledStep(step);
      // A step its worker's exit stopped (omega dev stopped) is Interrupted, never Failed (protocol worker-exit.ts).
      const interrupted = isStudioInterruptedStep(step);
      return nodeId === undefined ? { kind: "ignored" } : { kind: "step.failed", nodeId, superstep, cancelled, ...(interrupted ? { interrupted } : {}) };
    }
    case "workflow.step.waiting": return nodeId === undefined ? { kind: "ignored" } : { kind: "step.waiting", nodeId, superstep };
    case "workflow.checkpointed": {
      const checkpoint = data.checkpoint as StudioCheckpoint | undefined;
      return checkpoint !== undefined && typeof checkpoint.id === "string" ? { kind: "checkpointed", checkpoint } : { kind: "ignored" };
    }
    case "studio.replayed": return { kind: "replayed" };
    case "studio.end": return typeof data.status === "string" && RUN_STATUSES.has(data.status)
      ? { kind: "end", status: data.status as StudioRunStatus }
      : { kind: "ignored" };
    default: return { kind: "ignored" };
  }
}
