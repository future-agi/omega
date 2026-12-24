import type { JsonObject, RunOutput, ToolResult } from "@omega/core";
import type {
  ElasticMemberToolEvent,
  ElasticMemberToolCallEvent,
  SocietyMemberToolEvent,
  SocietyMemberToolCallEvent,
} from "../society/tool-member-runner.js";
import { INDEPENDENT_REVIEWER_ID } from "./independent-review.js";

export function elasticMemberToolEventId(event: ElasticMemberToolEvent | ElasticMemberToolCallEvent): string {
  const callId = "call" in event ? event.call.id : event.result.id;
  const identity = event.identity;
  return identity === undefined ? `elastic-${event.unitId}-${callId}`
    : `elastic-${JSON.stringify([event.unitId, identity.runId, identity.turn, identity.callIndex, identity.callId])}`;
}

export function societyMemberToolEventId(event: SocietyMemberToolEvent | SocietyMemberToolCallEvent): string {
  const callId = "call" in event ? event.call.id : event.result.id;
  const identity = event.identity;
  return identity === undefined ? `society-${event.memberId}-${event.subtaskId}-${callId}`
    : `society-${JSON.stringify([event.memberId, event.subtaskId, identity.runId, identity.turn, identity.callIndex, identity.callId])}`;
}

export function elasticMemberToolEventToToolResult(event: ElasticMemberToolEvent): ToolResult {
  const metadata: JsonObject = {
    ...(event.result.metadata ?? {}),
    elasticMember: {
      unitId: event.unitId,
      subtask: event.subtask,
      toolName: event.result.name,
      identityScope: event.identity === undefined ? "unscoped" : "runtime-plan-entry",
      ...(event.identity !== undefined ? { identity: { ...event.identity } } : {}),
    },
  };
  return {
    id: elasticMemberToolEventId(event),
    name: `elastic:${event.result.name}`,
    ok: event.result.ok,
    content: {
      unitId: event.unitId,
      subtask: event.subtask,
      tool: event.result.name,
      result: event.result.content,
    },
    metadata,
    ...(event.result.artifacts !== undefined ? { artifacts: event.result.artifacts } : {}),
    ...(event.result.error !== undefined ? { error: event.result.error } : {}),
    ...(event.result.media !== undefined ? { media: event.result.media } : {}),
  };
}

export function societyMemberToolEventToToolResult(event: SocietyMemberToolEvent): ToolResult {
  const metadata: JsonObject = {
    ...(event.result.metadata ?? {}),
    societyMember: {
      memberId: event.memberId,
      subtaskId: event.subtaskId,
      objective: event.objective,
      toolName: event.result.name,
      identityScope: event.identity === undefined ? "unscoped" : "runtime-plan-entry",
      ...(event.identity !== undefined ? { identity: { ...event.identity } } : {}),
    },
  };
  return {
    id: societyMemberToolEventId(event),
    name: `${event.memberId === INDEPENDENT_REVIEWER_ID ? "reviewer" : "society"}:${event.result.name}`,
    ok: event.result.ok,
    content: {
      memberId: event.memberId,
      subtaskId: event.subtaskId,
      objective: event.objective,
      tool: event.result.name,
      result: event.result.content,
    },
    metadata,
    ...(event.result.artifacts !== undefined ? { artifacts: event.result.artifacts } : {}),
    ...(event.result.error !== undefined ? { error: event.result.error } : {}),
    ...(event.result.media !== undefined ? { media: event.result.media } : {}),
  };
}

export function runOutputWithAdditionalToolResults(
  run: RunOutput,
  additionalToolResults: readonly ToolResult[],
): RunOutput {
  if (additionalToolResults.length === 0) {
    return run;
  }
  return {
    ...run,
    toolResults: [...run.toolResults, ...additionalToolResults],
  };
}
