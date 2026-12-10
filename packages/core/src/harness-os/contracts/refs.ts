/**
 * harness-os/contracts/refs.ts - portable, protocol-stamped references to the moving parts of a
 * running harness: agent processes, content artifacts, memory scopes, and realtime sessions. Each
 * `create*` factory trims/normalizes input and drops undefined fields so refs are stable to
 * compare and safe to serialize.
 *
 * Since phase A of the `@omega/memory` package extraction, the ref TYPES and the memory-scope-ref
 * factory live in `@omega/memory` (the memory event log enforces them); they are re-exported here
 * unchanged. The process/artifact/realtime factories remain below.
 */

import {
  OMEGA_AGENT_PROCESS_REF_PROTOCOL,
  OMEGA_ARTIFACT_REF_PROTOCOL,
  OMEGA_REALTIME_SESSION_REF_PROTOCOL
} from "./protocols.js";
import { cleanObject, optionalText, requiredText, uniqueStrings } from "./internal.js";
import type {
  AgentProcessRef,
  AgentProcessRefInput,
  ArtifactRef,
  ArtifactRefInput,
  RealtimeSessionRef,
  RealtimeSessionRefInput
} from "@omega/memory";

export type {
  AgentProcessKind,
  AgentProcessRef,
  AgentProcessRefInput,
  AgentProcessStatus,
  ArtifactRef,
  ArtifactRefInput,
  ArtifactRefKind,
  OmegaMemoryScopeKind,
  OmegaMemoryScopeRef,
  OmegaMemoryScopeRefInput,
  RealtimeSessionRef,
  RealtimeSessionRefInput,
  RealtimeSessionStatusRef
} from "@omega/memory";
export { createMemoryScopeRef } from "@omega/memory";

export function createAgentProcessRef(input: AgentProcessRefInput): AgentProcessRef {
  return cleanObject({
    protocol: ownField(input, "protocol") ?? OMEGA_AGENT_PROCESS_REF_PROTOCOL,
    id: requiredText(input.id, "id"),
    kind: ownField(input, "kind"),
    status: ownField(input, "status"),
    agentId: optionalText(ownField(input, "agentId")),
    agentName: optionalText(ownField(input, "agentName")),
    societyId: optionalText(ownField(input, "societyId")),
    sessionId: optionalText(ownField(input, "sessionId")),
    traceId: optionalText(ownField(input, "traceId")),
    parentProcessId: optionalText(ownField(input, "parentProcessId")),
    host: optionalText(ownField(input, "host")),
    startedAt: optionalText(ownField(input, "startedAt")),
    metadata: ownField(input, "metadata")
  }) as AgentProcessRef;
}

export function createArtifactRef(input: ArtifactRefInput): ArtifactRef {
  if (input.sizeBytes !== undefined && (!Number.isFinite(input.sizeBytes) || input.sizeBytes < 0)) {
    throw new Error("ArtifactRef sizeBytes must be a non-negative finite number.");
  }
  return cleanObject({
    protocol: input.protocol ?? OMEGA_ARTIFACT_REF_PROTOCOL,
    id: requiredText(input.id, "id"),
    kind: input.kind,
    uri: optionalText(input.uri),
    sha256: optionalText(input.sha256),
    contentType: optionalText(input.contentType),
    sizeBytes: input.sizeBytes,
    createdAt: optionalText(input.createdAt),
    metadata: input.metadata
  }) as ArtifactRef;
}

export function createRealtimeSessionRef(input: RealtimeSessionRefInput): RealtimeSessionRef {
  return cleanObject({
    protocol: input.protocol ?? OMEGA_REALTIME_SESSION_REF_PROTOCOL,
    id: requiredText(input.id, "id"),
    provider: optionalText(input.provider),
    roomId: optionalText(input.roomId),
    roomName: optionalText(input.roomName),
    jobId: optionalText(input.jobId),
    dispatchId: optionalText(input.dispatchId),
    status: input.status,
    participantIds: uniqueStrings(input.participantIds),
    processId: optionalText(input.processId),
    startedAt: optionalText(input.startedAt),
    endedAt: optionalText(input.endedAt),
    metadata: input.metadata
  }) as RealtimeSessionRef;
}
import { ownField } from "../../own-fields.js";
