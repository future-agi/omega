import { approvalBindingKey } from "./approval-arguments.js";
import { canonicalJson } from "./canonical-json.js";
import { ownField } from "./own-fields.js";
import { checkpointApprovalBindings, handoffReviewRoute, workflowApprovalAliasReused } from "./workflow-approval-bindings.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { AgentWorkflowCheckpoint, AgentWorkflowRunInput } from "./workflow.js";

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

export class WorkflowApprovalBindingError extends Error {
  override readonly name = "WorkflowApprovalBindingError";
}

interface HandoffReplayedWait {
  readonly approvalId: string;
  readonly route: string | undefined;
  readonly input: JsonValue;
}

type HandoffReplayIdentity = { readonly runId: string; readonly attempt: string };

export interface WorkflowHandoffReplay extends HandoffReplayedWait {
  readonly acceptance: (HandoffReplayIdentity & { readonly keys: ReadonlySet<string> }) | undefined;
}

/** Scope a partial acceptance to the waiting occurrence that carries it. */
export function handoffAcceptanceKey(
  identity: HandoffReplayIdentity, gate: JsonValue, itemIndex: number | undefined,
  pending: HandoffReplayedWait, route: string, input: JsonValue
): string {
  return approvalBindingKey({
    runId: identity.runId, attempt: identity.attempt, gateId: canonicalJson([gate, pending.approvalId, route]),
    ...(itemIndex === undefined ? {} : { itemIndex }), args: [route, input, pending.route ?? null, pending.input]
  });
}

/** Keep a reviewed decision on the node invocation selected at the resume boundary. */
export function workflowApprovalScope(
  input: AgentWorkflowRunInput, checkpoint: AgentWorkflowCheckpoint, runId: string | undefined, time: number,
  history: readonly AgentWorkflowCheckpoint[], childRunId?: string
) {
  const metadata = ownField(input, "metadata");
  const bag = metadata === undefined ? undefined : ownField(metadata, "workflowApprovals");
  const pending = checkpointApprovalBindings(childRunId ?? runId ?? "", checkpoint);
  const selected = new Map<string, (typeof pending)[number]>();
  const byNode = new Map<string, JsonObject>();
  const add = (nodeId: string, key: string, decision: JsonObject[string]) => {
    const existing = byNode.get(nodeId) ?? Object.create(null) as JsonObject;
    existing[key] = decision;
    byNode.set(nodeId, existing);
  };
  const handoffs = new Map<string, WorkflowHandoffReplay>();
  const replay = ownField(checkpoint.state, "handoffReplay");
  const producer = isObject(replay) ? ownField(replay, "runId") : undefined;
  const lineage = isObject(replay) ? ownField(replay, "lineageId") : undefined;
  const matchesRun = typeof producer === "string" && (childRunId !== undefined ? producer === childRunId
    : runId === undefined || producer === runId || lineage === runId);
  for (const gate of pending) {
    if (gate.waiting.path !== undefined || !gate.approvalId.startsWith("handoff:")) continue;
    const accepted = ownField(gate.waiting, "acceptedHandoffs");
    handoffs.set(gate.nodeId, {
      approvalId: gate.approvalId, route: handoffReviewRoute(gate.waiting), input: gate.input,
      acceptance: matchesRun && Array.isArray(accepted) ? {
        runId: producer, attempt: checkpoint.id, keys: new Set(accepted.filter((key): key is string => typeof key === "string"))
      } : undefined
    });
  }
  if (!isObject(bag) && handoffs.size === 0) return undefined;
  const entries = Object.entries(isObject(bag) ? bag : {});
  const bound = entries.some(([key]) => key.startsWith("approval:v1:"));
  // SDK replays and failed-step retries may supply legacy preapprovals before a gate waits.
  // A synthetic child fork can also reopen siblings before any approval is presented.
  if (!bound && (checkpoint.phase !== "waiting" || (pending.length === 0 && ownField(checkpoint.state, "childForkState") === true))) return undefined;
  for (const [key, value] of entries) {
    const exact = key.startsWith("approval:v1:");
    const matches = pending.filter(gate => exact ? gate.id === key : approvalReadsAlias(gate, key));
    if (exact && matches.length === 0) throw new WorkflowApprovalBindingError("Approval decision does not match this waiting checkpoint and review input.");
    const nodeMatches = exact ? [] : pending.filter(gate => gate.nodeId === key);
    if (matches.length > 1 || nodeMatches.length > 1) {
      const ids = [...new Set([...matches, ...(nodeMatches.length > 1 ? nodeMatches : [])].map(gate => gate.id))];
      throw new WorkflowApprovalBindingError(`Approval key ${key} matches more than one pending approval; use one of: ${ids.join(", ")}`);
    }
    const gate = matches[0];
    if (gate === undefined) continue;
    assertHandoffReviewRoute(checkpoint, gate);
    if (!exact && workflowApprovalAliasReused(history, { ...gate, checkpointId: checkpoint.id })) {
      throw new WorkflowApprovalBindingError("Approval alias identifies an earlier gate; use the current approval identity.");
    }
    if (selected.has(gate.id)) throw new WorkflowApprovalBindingError("More than one decision was supplied for this approval gate.");
    if (typeof gate.waiting.expiresAt === "string" && Date.parse(gate.waiting.expiresAt) <= time) throw new WorkflowApprovalBindingError("Approval decision has expired.");
    selected.set(gate.id, gate);
    add(gate.nodeId, gate.waiting.path === undefined ? gate.approvalId : gate.id, value);
  }
  if (selected.size > 0 && Object.hasOwn(checkpoint.state, "input") && canonicalJson(checkpoint.state.input) !== canonicalJson(input.input)) {
    throw new WorkflowApprovalBindingError("Approval decision does not match the original run input.");
  }
  return {
    selected: [...selected.values()].map(({ id, nodeId, input, approvalId, waiting }) => ({ id, nodeId, input, approvalId, path: waiting.path, handoffRoute: handoffReviewRoute(waiting) })),
    bindChild(nodeId: string, id: string, key: string): void {
      const local = byNode.get(nodeId)!;
      if (Object.hasOwn(local, key)) throw new WorkflowApprovalBindingError("More than one decision was supplied for this approval gate.");
      local[key] = local[id]!;
      delete local[id];
    },
    takeHandoff(nodeId: string): WorkflowHandoffReplay | undefined {
      const handoff = handoffs.get(nodeId);
      handoffs.delete(nodeId);
      return handoff;
    },
    inputFor(nodeId: string | undefined): AgentWorkflowRunInput {
      const local = nodeId === undefined ? undefined : byNode.get(nodeId);
      return { ...input, metadata: { ...metadata, workflowApprovals: { ...local } } };
    }
  };
}

/** An agent's legacy handoff wait cannot prove which route was reviewed. */
export function assertHandoffReviewRoute(checkpoint: AgentWorkflowCheckpoint, gate: { approvalId: string; nodeId: string; waiting: JsonObject }): void {
  if (gate.waiting.path !== undefined || !gate.approvalId.startsWith("handoff:") || handoffReviewRoute(gate.waiting) !== undefined) return;
  const steps = ownField(checkpoint.state, "steps");
  if (Array.isArray(steps) && steps.some(step => isObject(step) && ownField(step, "kind") === "agent"
    && ownField(step, "nodeId") === gate.nodeId && ownField(step, "superstep") === checkpoint.superstep)) {
    throw new WorkflowApprovalBindingError(`This checkpoint was recorded before handoff routes (${checkpoint.id}). Replay from before the handoff to request a fresh approval.`);
  }
}

/** The unqualified node fallback applies only to a native non-loop approval step. */
export function approvalReadsAlias(gate: { approvalId: string; nodeId: string; waiting: JsonObject }, key: string): boolean {
  return gate.approvalId === key || (gate.waiting.path === undefined && gate.nodeId === key &&
    !gate.approvalId.startsWith("handoff:") && !/#pass\d+(?:\.\d+)*$/u.test(gate.approvalId));
}
