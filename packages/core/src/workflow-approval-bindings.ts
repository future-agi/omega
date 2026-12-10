import { ownField } from "./own-fields.js";
import { approvalBindingKey } from "./approval-arguments.js";
import { canonicalJson } from "./canonical-json.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { AgentWorkflowCheckpoint } from "./workflow.js";

interface ApprovalWaitingState extends JsonObject {
  readonly nodeId: string;
}

interface ApprovalAliasTarget {
  readonly approvalId: string;
  readonly checkpointId: string;
  readonly nodeId: string;
  readonly input: JsonValue;
}

function approvalAlias(waiting: ApprovalWaitingState): string {
  return typeof waiting.approvalId === "string" && waiting.approvalId.trim() ? waiting.approvalId.trim() : waiting.nodeId;
}

/** A legacy alias cannot identify a different gate after it has named one on this run. */
export function workflowApprovalAliasReused(history: readonly AgentWorkflowCheckpoint[], request: ApprovalAliasTarget, decided = false): boolean {
  const reviewed = canonicalJson(request.input);
  for (const checkpoint of history) {
    if (checkpoint.id === request.checkpointId) break;
    if (checkpointApprovalWaitingStates(checkpoint).some(({ waiting }) => approvalAlias(waiting) === request.approvalId &&
      (decided || waiting.nodeId !== request.nodeId || canonicalJson(waiting.input ?? null) !== reviewed))) return true;
  }
  return false;
}

export function handoffReviewRoute(waiting: JsonObject): string | undefined {
  const route = ownField(waiting, "handoffRoute");
  return typeof route === "string" ? route : undefined;
}

/** The binding source shared by the durable queue and the resume runner. */
export function checkpointApprovalBindings(runId: string, checkpoint: AgentWorkflowCheckpoint) {
  return checkpointApprovalWaitingStates(checkpoint).map(({ waiting, stepIndex, itemIndex }) => {
    const { nodeId } = waiting;
    const approvalId = approvalAlias(waiting);
    const input = JSON.parse(JSON.stringify(waiting.input ?? null)) as JsonValue;
    const gateId = JSON.stringify([nodeId, approvalId, waiting.path ?? null]);
    const route = handoffReviewRoute(waiting);
    const id = approvalBindingKey({ runId, attempt: checkpoint.id, gateId, stepIndex, itemIndex, args: route === undefined ? input : [route, input] });
    return { id, approvalId, nodeId, input, waiting };
  });
}

function checkpointApprovalWaitingStates(checkpoint: AgentWorkflowCheckpoint): readonly { waiting: ApprovalWaitingState; stepIndex: number; itemIndex: number }[] {
  if (checkpoint.phase !== "waiting") return [];
  const steps = checkpoint.state.steps;
  if (!Array.isArray(steps)) {
    return [];
  }
  const waitingNodeIds = new Set(checkpoint.nextNodeIds);
  const states: { waiting: ApprovalWaitingState; stepIndex: number; itemIndex: number }[] = [];
  for (const [stepIndex, rawStep] of steps.entries()) {
    if (!isJsonObject(rawStep) || !isJsonObject(rawStep.waiting)) {
      continue;
    }
    const status = Object.hasOwn(rawStep, "status") && typeof rawStep.status === "string" ? rawStep.status : undefined;
    if (status !== undefined && status !== "waiting") {
      continue;
    }
    const superstep = typeof rawStep.superstep === "number" ? rawStep.superstep : undefined;
    if (superstep !== undefined && superstep !== checkpoint.superstep) {
      continue;
    }
    // A workflow or map step whose children wait in several places lists each wait under `pending`.
    const pending = rawStep.waiting.pending;
    const waitingStates = Array.isArray(pending) ? pending : [rawStep.waiting];
    for (const [itemIndex, waiting] of waitingStates.entries()) {
      if (!isJsonObject(waiting) || waiting.kind !== "approval") {
        continue;
      }
      const nodeId = typeof waiting.nodeId === "string" ? waiting.nodeId : typeof rawStep.nodeId === "string" ? rawStep.nodeId : undefined;
      if (!nodeId) {
        continue;
      }
      if (waitingNodeIds.size > 0 && !waitingNodeIds.has(nodeId)) {
        continue;
      }
      const { pending: _pending, ...state } = waiting;
      states.push({ waiting: { ...state, nodeId }, stepIndex, itemIndex });
    }
  }
  return states;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
