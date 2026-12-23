/**
 * TRACE-FI — which spans of a running trace have not ended yet.
 *
 * The Future AGI sink sends a trace when its run ends, and the spans that have ended when a running
 * trace goes idle. A model or tool call slower than the idle interval must not be split in two: its
 * start event is held back (`OtelEgressOptions.encodeTrace`'s `hold`) and sent with its end. This
 * module names those start events. Pure: no I/O.
 */

import { isSameToolCall } from "./tool-call-pairing.js";
import { groupByRun, isRunTerminalEvent, openOtherRunStarts } from "./trace-call-lifecycle.js";
import { toOpenTelemetryGenAISpans } from "./tracing.js";
import type { JsonValue, TraceEvent } from "./types.js";

/**
 * The events that start a span which has not ended yet, in a run that has not ended: the
 * `run.started` of a run with no `run.finished`, `run.failed` or `run.cancelled`, the start of a workflow (or another
 * run with no `run.started`) that still goes on, and each
 * `model.requested` or `tool.started` whose response or finish has not arrived. The pairing is the
 * canonical one (`toOpenTelemetryGenAISpans`): a span is open when it maps with status `UNSET`.
 *
 * The Future AGI sink holds these back when a running trace goes idle, so a model or tool call slower
 * than the idle interval is sent once, whole, with its end, instead of split in two.
 */
export function futureAgiOpenSpanStarts(events: readonly TraceEvent[]): TraceEvent[] {
  const sorted = [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  // A paused workflow has ended for this process: what it left open goes out as it is.
  const endedRuns = new Set(sorted.filter((event) => isRunTerminalEvent(event) || event.kind === "workflow.waiting")
    .map((event) => event.runId));
  const starts = new Set(openOtherRunStarts(sorted)), runs = groupByRun(sorted);
  for (const span of toOpenTelemetryGenAISpans(sorted)) {
    const runId = stringOf(span.attributes["omega.run.id"]);
    if (span.status.code !== "UNSET" || runId === undefined || endedRuns.has(runId)) continue;
    const runEvents = runs.get(runId) ?? [], operation = stringOf(span.attributes["gen_ai.operation.name"]);
    const start =
      operation === "invoke_agent" || span.parentSpanId === undefined
        ? runEvents.find((event) => event.runId === runId && event.kind === "run.started")
        : operation === "chat"
          ? runEvents.find(
              (event) =>
                event.runId === runId &&
                event.kind === "model.requested" &&
                event.timestamp === span.startTime &&
                event.data.turn === span.attributes["omega.turn"]
            )
          : operation === "execute_tool"
            ? runEvents.find(
                (event) =>
                  event.runId === runId &&
                  event.kind === "tool.started" &&
                  event.timestamp === span.startTime &&
                  isSameToolCall(event.data, { callId: span.attributes["omega.tool.call_id"], name: span.attributes["gen_ai.tool.name"] })
              )
            : undefined;
    if (start !== undefined) starts.add(start);
  }
  return [...starts];
}

function stringOf(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
