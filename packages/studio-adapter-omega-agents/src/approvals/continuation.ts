import type { OmegaAgentInput, OmegaAgentPendingApproval, OmegaAgentSessionSnapshot } from "@omega/agent-harness/agents";
import { canonicalJson, checkpointApprovalBindings, type JsonObject, type OmegaWorkflowResumeOptions } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";

function reviewedApproval(
  snapshot: OmegaAgentSessionSnapshot | undefined, sessionId: string, options: OmegaWorkflowResumeOptions, reask = false
) {
  const pending = snapshot?.pendingApproval;
  const checkpoint = options.checkpoint;
  if (checkpoint.phase !== "waiting" || checkpoint.state.omegaAgentSessionId !== sessionId ||
    pending === undefined || pending.sessionId !== sessionId || checkpoint.state.omegaAgentApprovalId !== pending.approvalId) {
    if (reask) throw approvalMismatch("The harness advanced beyond the reviewed approval; Continue sent no decision", "harness_advanced");
    throw approvalMismatch("The harness no longer waits at this approval; nothing was replayed");
  }
  const runId = Object.hasOwn(options, "runId") ? options.runId : undefined;
  const gates = checkpointApprovalBindings(runId ?? "", checkpoint);
  const gate = gates[0];
  if (gates.length !== 1 || gate === undefined || gate.nodeId !== "agent" || gate.approvalId !== pending.approvalId ||
    canonicalJson(gate.input) !== canonicalJson(waitingApproval(pending).input)) {
    throw approvalMismatch("The harness pending calls differ from the reviewed call input; nothing was run");
  }
  return { pending, gate, runId };
}

/** Translate a decision bound to the claimed checkpoint and reviewed calls. */
export function approvalContinuation(
  snapshot: OmegaAgentSessionSnapshot | undefined, sessionId: string, options: OmegaWorkflowResumeOptions
): OmegaAgentInput {
  const { pending, gate, runId } = reviewedApproval(snapshot, sessionId, options);
  const bag = options.metadata?.workflowApprovals;
  if (object(bag) && (typeof runId !== "string" || !runId || Object.keys(bag).length !== 1 || !Object.hasOwn(bag, gate.id))) {
    throw approvalMismatch("The approval decision does not match this harness run, checkpoint and reviewed calls; nothing was run");
  }
  const decision = object(bag) && Object.hasOwn(bag, gate.id) ? bag[gate.id] : undefined;
  const approved = typeof decision === "boolean" ? decision
    : decision !== null && typeof decision === "object" && !Array.isArray(decision) && Object.hasOwn(decision, "approved") ? decision.approved : undefined;
  if (typeof approved !== "boolean") {
    throw new StudioProtocolError("invalid_run", "Resolve this harness approval in the DECISION panel; Continue cannot approve it", 409);
  }
  const calls = decision !== null && typeof decision === "object" && !Array.isArray(decision) && Object.hasOwn(decision, "calls") ? decision.calls : undefined;
  // A call that asks a person takes an answer and no decision; without one the harness would refuse after the run was taken.
  const asking = pending.requests.filter((request) => request.ask !== undefined).map((request) => request.callId);
  const acting = pending.requests.filter((request) => request.ask === undefined).map((request) => request.callId);
  const answers = object(decision) && Object.hasOwn(decision, "answers") ? decision.answers : undefined;
  if (asking.length > 0 && !approved) throw approvalMismatch("The agent asks a question, which takes an answer and no rejection; nothing was run");
  if (asking.length > 0 && (!object(answers) || Object.keys(answers).length !== asking.length || !asking.every((id) => Object.hasOwn(answers, id)))) {
    throw approvalMismatch("Send one answer for every question this request asks; nothing was run");
  }
  let decisions: Record<string, boolean>;
  if (calls === undefined) {
    decisions = Object.fromEntries(acting.map((id) => [id, approved]));
  } else {
    if (approved !== true) {
      throw new StudioProtocolError("invalid_run", "Per-call decisions come only with an approval; nothing was run", 409);
    }
    const sent = calls !== null && typeof calls === "object" && !Array.isArray(calls) ? calls : undefined;
    if (sent === undefined || Object.keys(sent).length !== acting.length || !acting.every((id) => Object.hasOwn(sent, id) && typeof sent[id] === "boolean")) {
      throw new StudioProtocolError("invalid_run", "Send one decision for every call this approval lists; nothing was run", 409);
    }
    decisions = Object.fromEntries(acting.map((id) => [id, sent[id] === true]));
  }
  return { sessionId, resume: { approvalId: pending.approvalId, decisions, ...(asking.length === 0 || !object(answers) ? {} : { answers }) },
    ...(options.signal === undefined ? {} : { signal: options.signal }) };
}

/** Read-only recovery: Studio consumed the decision, but the harness may still be waiting on the reviewed calls. */
export function approvalReask(
  snapshot: OmegaAgentSessionSnapshot | undefined, sessionId: string, options: OmegaWorkflowResumeOptions
): { session: OmegaAgentSessionSnapshot; pending: OmegaAgentPendingApproval } | undefined {
  const { state } = options.checkpoint;
  if (!Object.hasOwn(state, "studioOmegaAgentApprovalReask")) return undefined;
  if (options.metadata !== undefined && Object.hasOwn(options.metadata, "workflowApprovals")) {
    throw approvalMismatch("Continue cannot re-ask an approval and send a decision together");
  }
  if (snapshot === undefined) throw approvalMismatch("The harness session for the reviewed approval is missing; no decision was sent");
  const { pending, gate, runId } = reviewedApproval(snapshot, sessionId, options, true);
  if (!runId || state.studioOmegaAgentApprovalReask !== gate.id) {
    throw approvalMismatch("Continue does not match the consumed approval; no decision was sent");
  }
  return { session: snapshot, pending };
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function approvalMismatch(message: string, outcome?: "harness_advanced"): StudioProtocolError {
  return new StudioProtocolError("invalid_run", message, 409, { refusal: "omega_agent_approval_mismatch", ...(outcome === undefined ? {} : { outcome }) });
}

/** One atomic harness suspension may contain several calls. The panel explicitly decides the whole set. */
export function waitingApproval(pending: OmegaAgentPendingApproval): JsonObject {
  const questions = pending.requests.filter((request) => request.ask !== undefined).length;
  const calls = pending.requests.length - questions;
  const count = (number: number, noun: string) => number === 0 ? [] : [`${number} ${noun}${number === 1 ? "" : "s"}`];
  return { kind: "approval", nodeId: "agent", approvalId: pending.approvalId,
    label: `Omega Agents${pending.agent === "main" ? "" : ` (${pending.agent})`}: ${[...count(calls, "guarded call"), ...count(questions, "question")].join(" and ")}`,
    reason: questions === 0 ? "Approve or reject all of these exact calls once. Arguments cannot be edited."
      : calls === 0 ? "The agent goes on with your answer." : "The agent goes on with your answer. Arguments of its calls cannot be edited.",
    input: { sessionId: pending.sessionId, agent: pending.agent, requests: pending.requests.map(({ ask, ...request }) =>
      ask === undefined ? { ...request } : { ...request, ask: { question: ask.question, schema: ask.schema } }) } };
}
