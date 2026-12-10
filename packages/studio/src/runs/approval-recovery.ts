import { checkpointApprovalBindings, type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type AgentWorkflowStreamEvent, type JsonObject, type JsonValue } from "@omega/core";
import { ownField } from "../own-fields.js";
import type { StudioSelectedApproval } from "../resume-input.js";

const VERSION = 1;

type StudioApprovalRecovery = {
  readonly version: typeof VERSION;
  readonly claimId: string;
  readonly checkpointId: string;
} & ({ readonly decisions: JsonObject } | { readonly consumedGateIds: readonly string[] });

// Kept in the index input, outside caller metadata, Core's audit bag, and public events.
export type StudioIndexedApprovalInput = AgentWorkflowRunInput & { readonly studioApprovalRecovery?: StudioApprovalRecovery };

export function indexResumeApprovals(input: AgentWorkflowRunInput, claimId: string, approvals: readonly StudioSelectedApproval[]): StudioIndexedApprovalInput {
  const first = approvals[0];
  return first === undefined ? input : { ...input, studioApprovalRecovery: {
    version: VERSION, claimId, checkpointId: first.gate.checkpointId,
    decisions: Object.fromEntries(approvals.map(({ gate, value }) => [gate.id, value]))
  } };
}

function matchesRecovery(recovery: unknown, claimId: unknown, checkpointId: unknown): recovery is JsonObject {
  return isJsonObject(recovery) && ownField(recovery, "version") === VERSION
    && typeof claimId === "string" && ownField(recovery, "claimId") === claimId
    && typeof checkpointId === "string" && ownField(recovery, "checkpointId") === checkpointId;
}

export function pendingApprovalDecisions(recovery: StudioApprovalRecovery | undefined, claimId: unknown, checkpointId: unknown): JsonObject | undefined {
  if (!matchesRecovery(recovery, claimId, checkpointId) || Object.hasOwn(recovery, "consumedGateIds")) return undefined;
  const decisions = ownField(recovery, "decisions");
  return isJsonObject(decisions) ? decisions : undefined;
}

export function reaskOmegaAgentApproval(
  checkpoint: AgentWorkflowCheckpoint, runId: string, recovery: StudioApprovalRecovery | undefined, claimId: unknown
): AgentWorkflowCheckpoint | undefined {
  if (!matchesRecovery(recovery, claimId, checkpoint.id) || Object.hasOwn(recovery, "decisions")) return undefined;
  const consumed = ownField(recovery, "consumedGateIds");
  const gates = checkpointApprovalBindings(runId, checkpoint);
  const gate = gates[0];
  if (!Array.isArray(consumed) || consumed.length !== 1 || gates.length !== 1 || gate?.nodeId !== "agent" || consumed[0] !== gate.id) return undefined;
  // Private to this invocation; the original checkpoint stays in previousCheckpoints. The checkpoint
  // payload carries the authorization across the worker boundary, apart from caller metadata.
  return { ...checkpoint, state: { ...checkpoint.state, studioOmegaAgentApprovalReask: gate.id } };
}

/** The private change committed with the start event. Keep identities, not the decision payload. */
export function consumeApprovalDecisions(inputJson: unknown, claimId: unknown, checkpointId: unknown): string | undefined {
  if (typeof inputJson !== "string" || typeof claimId !== "string" || typeof checkpointId !== "string") return undefined;
  const input = JSON.parse(inputJson) as StudioIndexedApprovalInput;
  const decisions = pendingApprovalDecisions(ownField(input, "studioApprovalRecovery"), claimId, checkpointId);
  if (decisions === undefined) return undefined;
  const consumed: StudioIndexedApprovalInput = { ...input, studioApprovalRecovery: {
    version: VERSION, claimId, checkpointId, consumedGateIds: Object.keys(decisions)
  } };
  return JSON.stringify(consumed);
}

/** Core awaits the root superstep start before dispatch. Some adapters emit only a step start. */
export function approvalDispatchId(event: AgentWorkflowStreamEvent): string | undefined {
  return (event.path?.length ?? 0) === 0 && (event.kind === "workflow.superstep.started" || event.kind === "workflow.step.started")
    ? event.workflowRunId : undefined;
}

/** Remove inherited route acceptances from the resume snapshot, including waiting child snapshots. */
export function reaskHandoffApprovals(checkpoint: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint {
  return { ...checkpoint, state: stripHandoffReplay(checkpoint.state) };
}

function stripHandoffReplay(state: JsonObject): JsonObject {
  // Only visit checkpoint fields. Inputs and step outputs can contain arbitrary user data with these names.
  const { handoffReplay: _replay, ...rest } = state;
  const steps = ownField(state, "steps"), inFlight = ownField(state, "inFlightChildRuns");
  if (Array.isArray(steps)) rest.steps = steps.map(stripChildHandoffReplay);
  if (isJsonObject(inFlight)) rest.inFlightChildRuns = Object.fromEntries(Object.entries(inFlight).map(([id, step]) => [id, stripChildHandoffReplay(step)]));
  return rest;
}

function stripChildHandoffReplay(step: JsonValue): JsonValue {
  if (!isJsonObject(step)) return step;
  const children = ownField(step, "childRuns");
  if (!Array.isArray(children)) return step;
  return { ...step, childRuns: children.map((child) => {
    if (!isJsonObject(child)) return child;
    const checkpoint = ownField(child, "checkpoint");
    if (!isJsonObject(checkpoint)) return child;
    const state = ownField(checkpoint, "state");
    return isJsonObject(state) ? { ...child, checkpoint: { ...checkpoint, state: stripHandoffReplay(state) } } : child;
  }) };
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
