import { expect, it } from "vitest";
import { checkpointApprovalBindings, type AgentWorkflowCheckpoint } from "@omega/core";
import type { OmegaAgentPendingApproval, OmegaAgentSessionSnapshot } from "@omega/agent-harness/agents";
import { approvalContinuation, waitingApproval } from "./continuation.js";

const original: OmegaAgentPendingApproval = { approvalId: "release-1", sessionId: "session-a", suspendedAt: "2026-09-01T01:00:00.000Z", turn: 0,
  agent: "main", requests: [{ callId: "record-1", toolName: "workspace_edit", arguments: { path: "draft.txt" }, reason: "record reviewed result" }] };

function checkpoint(pending: OmegaAgentPendingApproval, id = "checkpoint-a"): AgentWorkflowCheckpoint {
  return { id, phase: "waiting", superstep: 0, createdAt: pending.suspendedAt, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"],
    state: { omegaAgentSessionId: pending.sessionId, omegaAgentApprovalId: pending.approvalId, steps: [{ waiting: waitingApproval(pending) }] } };
}

const runId = "run-a";
const binding = (at: AgentWorkflowCheckpoint) => checkpointApprovalBindings(runId, at)[0]!.id;
function decide(snapshot: Partial<OmegaAgentSessionSnapshot>, at: AgentWorkflowCheckpoint, key = binding(at), session = original.sessionId, run = runId) {
  return approvalContinuation(snapshot as OmegaAgentSessionSnapshot, session, { checkpoint: at, runId: run, metadata: { workflowApprovals: { [key]: true } } });
}

it("refuses a saved decision when the harness has committed, changed sessions or reached a later gate", () => {
  const displayed = checkpoint(original);
  expect(decide({ pendingApproval: original }, displayed)).toEqual({ sessionId: "session-a", resume: { approvalId: "release-1", decisions: { "record-1": true } } });
  expect(() => decide({}, displayed)).toThrow(/approval/);
  const other = { ...original, sessionId: "session-b" };
  expect(() => decide({ pendingApproval: other }, displayed, binding(displayed), other.sessionId)).toThrow(/approval/);
  const later = { ...original, approvalId: "release-2" };
  expect(() => decide({ pendingApproval: later }, checkpoint(later, "checkpoint-b"), binding(displayed))).toThrow(/approval decision/i);
  expect(() => decide({ pendingApproval: original }, displayed, binding(displayed), original.sessionId, "run-b")).toThrow(/approval decision/i);
});

it("refuses a saved approval when its pending call arguments differ from the checkpoint review", () => {
  const moved = { ...original, requests: [{ ...original.requests[0]!, arguments: { path: "release.txt" } }] };
  expect(() => decide({ pendingApproval: moved }, checkpoint(original))).toThrow(/reviewed call input/);
});

it("refuses a retained native alias on a superseding checkpoint with different call input", () => {
  const moved = { ...original, requests: [{ ...original.requests[0]!, arguments: { path: "release.txt" } }] };
  const displayed = checkpoint(original), later = checkpoint(moved, "checkpoint-b");
  expect(() => decide({ pendingApproval: moved }, later, original.approvalId)).toThrow(/approval decision/i);
  expect(() => decide({ pendingApproval: moved }, later, binding(displayed))).toThrow(/approval decision/i);
  expect(() => decide({ pendingApproval: moved }, checkpoint(moved), binding(displayed))).toThrow(/approval decision/i);
  expect(decide({ pendingApproval: moved }, later).resume?.decisions).toEqual({ "record-1": true });
});
