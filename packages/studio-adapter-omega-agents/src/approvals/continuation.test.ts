import { expect, it } from "vitest";
import { checkpointApprovalBindings, type JsonValue, type OmegaWorkflowResumeOptions } from "@omega/core";
import { approvalContinuation, waitingApproval } from "./continuation.js";

function decided(checkpoint: OmegaWorkflowResumeOptions["checkpoint"], value: JsonValue): OmegaWorkflowResumeOptions {
  const runId = "run-one";
  const [gate] = checkpointApprovalBindings(runId, checkpoint);
  return { checkpoint, runId, metadata: { workflowApprovals: { [gate!.id]: value } } };
}

it("cannot turn Continue or a stale checkpoint into an approval", () => {
  const pending = { approvalId: "approval-one", sessionId: "session", suspendedAt: new Date().toISOString(), turn: 0, agent: "main" as const,
    requests: [{ callId: "call-one", toolName: "workspace_edit", arguments: {}, reason: "write" }] };
  const snapshot = { pendingApproval: pending } as Parameters<typeof approvalContinuation>[0];
  const checkpoint = { id: "checkpoint", phase: "waiting" as const, superstep: 0, createdAt: new Date().toISOString(),
    completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"],
    state: { omegaAgentSessionId: "session", omegaAgentApprovalId: "approval-one", steps: [{ waiting: waitingApproval(pending) }] } };
  expect(() => approvalContinuation(snapshot, "session", { checkpoint })).toThrow(/DECISION/);
  expect(() => approvalContinuation(snapshot, "other", decided(checkpoint, true))).toThrow(/no longer waits/);
  expect(() => approvalContinuation(undefined, "session", decided(checkpoint, true))).toThrow(/no longer waits/);
  expect(approvalContinuation(snapshot, "session", decided(checkpoint, false)))
    .toEqual({ sessionId: "session", resume: { approvalId: "approval-one", decisions: { "call-one": false } } });
});

it("sends each call its own decision and refuses a missing one", () => {
  const pending = { approvalId: "approval-one", sessionId: "session", suspendedAt: new Date().toISOString(), turn: 0, agent: "main" as const,
    requests: [{ callId: "call-one", toolName: "workspace_edit", arguments: {}, reason: "write" },
      { callId: "call-two", toolName: "workspace_edit", arguments: {}, reason: "write" }] };
  const snapshot = { pendingApproval: pending } as Parameters<typeof approvalContinuation>[0];
  const checkpoint = { id: "checkpoint", phase: "waiting" as const, superstep: 0, createdAt: new Date().toISOString(),
    completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"],
    state: { omegaAgentSessionId: "session", omegaAgentApprovalId: "approval-one", steps: [{ waiting: waitingApproval(pending) }] } };
  expect(approvalContinuation(snapshot, "session", decided(checkpoint, { approved: true, calls: { "call-one": true, "call-two": false } })).resume?.decisions)
    .toEqual({ "call-one": true, "call-two": false });
  expect(() => approvalContinuation(snapshot, "session", decided(checkpoint, { approved: true, calls: { "call-one": true } }))).toThrow(/every call/);
});

it("a resume with approved:false and calls is refused", () => {
  const pending = { approvalId: "approval-one", sessionId: "session", suspendedAt: new Date().toISOString(), turn: 0, agent: "main" as const,
    requests: [{ callId: "call-one", toolName: "workspace_edit", arguments: {}, reason: "write" }] };
  const snapshot = { pendingApproval: pending } as Parameters<typeof approvalContinuation>[0];
  const checkpoint = { id: "checkpoint", phase: "waiting" as const, superstep: 0, createdAt: new Date().toISOString(),
    completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"],
    state: { omegaAgentSessionId: "session", omegaAgentApprovalId: "approval-one", steps: [{ waiting: waitingApproval(pending) }] } };
  expect(() => approvalContinuation(snapshot, "session", decided(checkpoint, { approved: false, calls: { "call-one": true } }))).toThrow(/nothing was run/);
  expect(approvalContinuation(snapshot, "session", decided(checkpoint, { approved: false })).resume?.decisions).toEqual({ "call-one": false });
});

it("shows a pending question and its answer schema beside the guarded call", () => {
  const pending = { approvalId: "approval-one", sessionId: "session", suspendedAt: new Date().toISOString(), turn: 0, agent: "main" as const,
    requests: [{ callId: "call-one", toolName: "omega_ask_color", arguments: {}, reason: "ask",
      ask: { question: "Which color?", schema: { type: "string" } } },
    { callId: "call-two", toolName: "workspace_edit", arguments: {}, reason: "write" }] };
  const waiting = waitingApproval(pending);
  expect(waiting.input).toEqual({ sessionId: "session", agent: "main", requests: [
    { callId: "call-one", toolName: "omega_ask_color", arguments: {}, reason: "ask", ask: { question: "Which color?", schema: { type: "string" } } },
    { callId: "call-two", toolName: "workspace_edit", arguments: {}, reason: "write" }] });
});

it("refuses a pending call whose arguments differ from the reviewed checkpoint", () => {
  const pending = { approvalId: "approval-one", sessionId: "session", suspendedAt: new Date().toISOString(), turn: 0, agent: "main" as const,
    requests: [{ callId: "call-one", toolName: "workspace_edit", arguments: { path: "draft.md" }, reason: "write" }] };
  const snapshot = { pendingApproval: { ...pending, requests: [{ ...pending.requests[0]!, arguments: { path: "release.md" } }] } } as Parameters<typeof approvalContinuation>[0];
  const checkpoint = { id: "checkpoint", phase: "waiting" as const, superstep: 0, createdAt: new Date().toISOString(),
    completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"],
    state: { omegaAgentSessionId: "session", omegaAgentApprovalId: "approval-one", steps: [{ waiting: waitingApproval(pending) }] } };
  expect(() => approvalContinuation(snapshot, "session", decided(checkpoint, true)))
    .toThrow(/reviewed call input/);
});
