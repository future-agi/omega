// A subagent's end that arrives after its run's attempt settled: one concern. The run's durable log is owner-fenced
// and refuses an event once the attempt is over, so a terminal `studio.subagent` event (the child finished, failed,
// timed out or was cancelled) is kept in the server's bounded in-memory record instead (active-runs.ts) and the trace
// tree folds it in after the log's events. Any other late event is not kept. The event is kept only for the run id the
// caller names (the settled attempt's own run), not for the run id the event claims, so an event that names another
// run is dropped. What is kept is cut to the fields the trace tree reads, with long strings truncated, and an end that
// still exceeds `LATE_SUBAGENT_METADATA_BYTES` is dropped.

import type { AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import { STUDIO_SUBAGENT_EVENT_KIND } from "@omega/studio-protocol";

/** The most serialized JSON bytes of metadata one kept late subagent end may hold. */
export const LATE_SUBAGENT_METADATA_BYTES = 16_384;
/** The longest a string field of a kept late subagent end is, in characters. */
const FIELD_CHARS = 1_000;
const TEXT_FIELDS = ["phase", "sessionId", "subagentRunId", "parentSessionId", "task", "profileName", "runtime", "at", "code", "message", "childRunId", "outputPreview"] as const;
const NUMBER_FIELDS = ["durationMs", "exitCode"] as const;

const TERMINAL = new Set(["finished", "failed", "timed_out", "cancelled"]);

/** Where a late subagent end is kept (the run registry). */
export interface LateSubagentSink { addLateSubagent(runId: string, metadata: JsonObject): void }

/** The known fields of a subagent event's metadata, strings cut to `FIELD_CHARS`. */
function boundedMetadata(metadata: Record<string, unknown>): JsonObject {
  const kept: JsonObject = {};
  for (const key of TEXT_FIELDS) {
    const value = Object.hasOwn(metadata, key) ? metadata[key] : undefined;
    if (typeof value === "string") kept[key] = textStart(value, FIELD_CHARS);
    else if (value === null) kept[key] = null;
  }
  for (const key of NUMBER_FIELDS) {
    const value = Object.hasOwn(metadata, key) ? metadata[key] : undefined;
    if (typeof value === "number" && Number.isFinite(value)) kept[key] = value;
    else if (value === null) kept[key] = null;
  }
  if (Object.hasOwn(metadata, "valueFree") && typeof metadata.valueFree === "boolean") kept.valueFree = metadata.valueFree;
  return kept;
}

/**
 * Keeps `event` for `runId` (the settled attempt's own run) when it is a terminal `studio.subagent` event that names
 * that same run; says whether it did.
 */
export function keepLateSubagentEnd(sink: LateSubagentSink, event: AgentWorkflowStreamEvent, runId: string | undefined): boolean {
  if (String(event.kind) !== STUDIO_SUBAGENT_EVENT_KIND) return false;
  if (typeof runId !== "string" || runId === "" || event.workflowRunId !== runId) return false;
  const metadata = (event as unknown as { metadata?: unknown }).metadata;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  if (!TERMINAL.has(String((metadata as { phase?: unknown }).phase))) return false;
  const kept = boundedMetadata(metadata as Record<string, unknown>);
  if (Buffer.byteLength(JSON.stringify(kept)) > LATE_SUBAGENT_METADATA_BYTES) return false;
  sink.addLateSubagent(runId, kept);
  return true;
}
import { textStart } from "../whole-text.js";
