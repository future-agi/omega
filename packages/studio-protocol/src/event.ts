import { agentWorkflowStreamEventToJson, type AgentWorkflowStreamEvent } from "@omega/core/workflow";
import { StudioProtocolError } from "./errors.js";
import { isJsonValue, type JsonObject } from "./json.js";

export type StudioEvent = ReturnType<typeof studioEventFromCore>;

export function studioEventFromCore(event: AgentWorkflowStreamEvent): JsonObject {
  const value = JSON.parse(JSON.stringify(agentWorkflowStreamEventToJson(event))) as unknown;
  if (!isJsonValue(value) || typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StudioProtocolError("invalid_run", "workflow event is not JSON-safe");
  }
  // A JSON copy, never the runner-held object. Event payloads are user data and stay verbatim:
  // core's claim marker lives only on stored record metadata, which runner events never carry.
  return value;
}

export function parseStudioEvent(value: unknown): StudioEvent {
  if (!isJsonValue(value) || typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StudioProtocolError("invalid_run", "event must be a JSON object");
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.kind !== "string" || typeof candidate.timestamp !== "string" || typeof candidate.workflowRunId !== "string") {
    throw new StudioProtocolError("invalid_run", "event requires kind, timestamp and workflowRunId");
  }
  return value as StudioEvent;
}
