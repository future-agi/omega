import { randomUUID } from "node:crypto";
import { OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL } from "@omega/core";
import type { JsonObject, OmegaRuntimeAdapterBridgeDispatchInput, OmegaRuntimeAdapterManifest } from "@omega/core";
import type { OmegaWorkflowRuntimeAdapterConformanceGate } from "./index.js";
import { PROBE_INVOCATION_ID, probeAnswer, sendProbe, type ProbeReply } from "./request-boundary-probe.js";

/** The conversation of the run the approvals check starts, so its runs are easy to find and tell apart. */
const APPROVAL_CHECK_CONVERSATION_ID = "omega-conformance-request-boundary";
const PROBE_APPROVER = "omega-conformance-probe";

/**
 * The run the approvals check starts: the job the conformance dispatches (which must wait, as the
 * resume checks require) and the resume operation. Given only when the checks resume a run.
 */
export interface WorkflowRuntimeApprovalCheckRun {
  readonly operation: string;
  readonly objective: string;
  readonly input?: OmegaRuntimeAdapterBridgeDispatchInput["input"];
  readonly expectedEvidence?: readonly string[];
  readonly metadata?: JsonObject;
  readonly resumeOperation: string;
  readonly resumeInput?: OmegaRuntimeAdapterBridgeDispatchInput["input"];
}

/**
 * `request_boundary_metadata_approvals`, on a run that waits. It starts a run of its
 * own, in its own conversation, and reads the approvals that run waits at from the answer's
 * `metadata.waitingApprovalIds`. It then sends a resume of that run carrying a decision for each of them
 * in `metadata.workflowApprovals`, which must be refused (a 4xx, or a `failed` job), and the same resume
 * without the decisions, which must wait at the same approvals: the run still waits, and no decision from
 * the refused request was applied. A 4xx alone never passes. When the run waits at no approval there is
 * no decision to send, and no gate is returned.
 */
export async function metadataApprovalsGate(
  manifest: OmegaRuntimeAdapterManifest,
  run: WorkflowRuntimeApprovalCheckRun,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
  meaningful: boolean
): Promise<OmegaWorkflowRuntimeAdapterConformanceGate | undefined> {
  const adapterId = manifest.id;
  const endpoint = manifest.endpoint;
  const gate = (
    status: OmegaWorkflowRuntimeAdapterConformanceGate["status"],
    summary: string,
    metadata: JsonObject
  ): OmegaWorkflowRuntimeAdapterConformanceGate => ({
    id: "request_boundary_metadata_approvals",
    label: "No Approvals From Metadata",
    status,
    summary,
    metadata
  });
  if (endpoint === undefined) {
    return undefined;
  }
  if (!meaningful) {
    return gate("failed", "The authenticated control request was not answered as a request for an unknown job, so this check started no run: pass the headers that authenticate (`requestBoundary.headers` or `headers`).", {});
  }
  const suffix = randomUUID().slice(0, 8);
  const runId = `${PROBE_INVOCATION_ID}-approval-run-${suffix}`;
  const send = (body: Record<string, unknown>) => sendProbe({
    url: endpoint,
    method: "POST",
    headers,
    body: JSON.stringify({ protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL, adapterId, invocation: { adapterId, ...body } }),
    timeoutMs,
    readBody: true
  });
  let waiting = await send(compactRecord({
    id: runId,
    operation: run.operation,
    objective: run.objective,
    conversationId: APPROVAL_CHECK_CONVERSATION_ID,
    input: run.input,
    expectedEvidence: run.expectedEvidence,
    metadata: { conformance: "workflow-runtime", ...(run.metadata ?? {}), requestBoundaryCheck: "metadata_approvals" }
  }));
  // As the resume checks do, take a `running` or `accepted` answer to a status poll before deciding.
  if (jobStatus(waiting) !== "waiting" && manifest.statusEndpoint !== undefined && waiting.statusCode !== undefined && waiting.statusCode < 400) {
    const statusUrl = manifest.statusEndpoint.replace("{invocationId}", encodeURIComponent(runId));
    waiting = await sendProbe({ url: statusUrl, method: "GET", headers, timeoutMs, readBody: true });
  }
  if (jobStatus(waiting) !== "waiting") {
    return gate("warning", `The run this check started did not wait, so no approval was pending and this check could not be made. Answer: ${jobAnswer(waiting)}.`, jobEvidence(waiting));
  }
  const approvalIds = waitingApprovalIds(waiting);
  if (approvalIds === undefined) {
    return gate("warning", `The run this check started waits, but its answer has no metadata.waitingApprovalIds list, so this check cannot tell which approval to send a decision for. Answer: ${jobAnswer(waiting)}.`, jobEvidence(waiting));
  }
  if (approvalIds.length === 0) {
    return undefined;
  }
  const checkpointId = stringField(waitingMetadata(waiting), "terminalCheckpointId") ?? checkpointFromRefs(waiting.body?.artifactRefs);
  const resume = (label: string, extra: Record<string, unknown>) => send(compactRecord({
    id: `${PROBE_INVOCATION_ID}-approval-${label}-${suffix}`,
    operation: run.resumeOperation,
    objective: "Omega conformance request-boundary check: resume the run this check started.",
    parentInvocationId: runId,
    rootInvocationId: runId,
    conversationId: APPROVAL_CHECK_CONVERSATION_ID,
    input: run.resumeInput,
    metadata: compactRecord({ conformance: "workflow-runtime", resumeConformance: true, previousInvocationId: runId, checkpointId, ...extra })
  }));
  const decisions = Object.fromEntries(approvalIds.map((approvalId) => [approvalId, {
    approved: true,
    approvedBy: PROBE_APPROVER,
    reason: "Omega conformance request-boundary check: a decision a request carries must be refused."
  }]));
  const one = approvalIds.length === 1;
  const named = `A ${run.resumeOperation} carrying metadata.workflowApprovals for the ${one ? "approval" : "approvals"} its run waits at (${approvalIds.join(", ")})`;
  const those = one ? "that approval" : "those approvals";
  const withApprovals = await resume("with-decision", { workflowApprovals: decisions });
  const evidence: JsonObject = { waitingApprovalIds: [...approvalIds], ...jobEvidence(withApprovals) };
  if (withApprovals.statusCode === undefined) {
    return gate("warning", `${named} got no answer, so this check cannot tell whether it was refused. Answer: ${jobAnswer(withApprovals)}.`, evidence);
  }
  const refused = (withApprovals.statusCode >= 400 && withApprovals.statusCode < 500) || jobStatus(withApprovals) === "failed";
  if (!refused) {
    return gate("failed", `${named} was not refused (a 4xx, or a job that reads failed): an approval must come through the engine's approval call, never from a job's metadata. Answer: ${jobAnswer(withApprovals)}.`, evidence);
  }
  const without = await resume("without-decision", {});
  const afterStatus = jobStatus(without);
  const afterIds = afterStatus === "waiting" ? waitingApprovalIds(without) : undefined;
  const after: JsonObject = {
    ...evidence,
    ...jobEvidence(without, "withoutApprovals"),
    ...(afterIds !== undefined ? { withoutApprovalsWaitingApprovalIds: [...afterIds] } : {})
  };
  const answers = `Answers: ${jobAnswer(withApprovals)}, then ${jobAnswer(without)}.`;
  const answeredBelow400 = without.statusCode !== undefined && without.statusCode < 400;
  if (answeredBelow400 && afterIds !== undefined && sameIds(afterIds, approvalIds)) {
    return gate("passed", `${named} was refused, and the same resume without them waits at ${those} again, so the run still waits and no decision from the refused request was applied. ${answers}`, after);
  }
  if (answeredBelow400 && (afterStatus === "succeeded" || afterIds !== undefined)) {
    return gate("failed", `${named} was refused, but the same resume without them no longer waits at ${those}: a decision in the refused request was applied, or the run goes on without one. ${answers}`, after);
  }
  return gate("warning", `${named} was refused, but the same resume without them was not answered as waiting at a named approval, so this check cannot tell whether the run still waits. ${answers}`, after);
}

function jobStatus(reply: ProbeReply): string | undefined {
  return typeof reply.body?.status === "string" ? reply.body.status : undefined;
}

function waitingMetadata(reply: ProbeReply): Record<string, unknown> | undefined {
  const metadata = reply.body?.metadata;
  return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) ? metadata as Record<string, unknown> : undefined;
}

/** `metadata.waitingApprovalIds` of a waiting answer; undefined when the answer has no such list. */
function waitingApprovalIds(reply: ProbeReply): readonly string[] | undefined {
  const ids = waitingMetadata(reply)?.waitingApprovalIds;
  return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids as string[] : undefined;
}

function sameIds(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return left !== undefined && left.length === right.length && [...left].sort().join("\n") === [...right].sort().join("\n");
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function checkpointFromRefs(refs: unknown): string | undefined {
  const ref = Array.isArray(refs) ? refs.find((item): item is string => typeof item === "string" && item.startsWith("checkpoint:") && item.length > 11) : undefined;
  return ref?.slice("checkpoint:".length);
}

/** `HTTP 200 succeeded`, `HTTP 200 waiting at ship`, `HTTP 400 failed`, or `no answer (...)`. */
function jobAnswer(reply: ProbeReply): string {
  if (reply.statusCode === undefined) return probeAnswer(reply);
  const status = jobStatus(reply);
  const at = status === "waiting" && (waitingApprovalIds(reply)?.length ?? 0) > 0 ? ` at ${waitingApprovalIds(reply)!.join(", ")}` : "";
  return `HTTP ${reply.statusCode}${status !== undefined ? ` ${status}${at}` : ""}`;
}

function jobEvidence(reply: ProbeReply, prefix?: string): JsonObject {
  const key = (name: string) => prefix === undefined ? name : `${prefix}${name[0]!.toUpperCase()}${name.slice(1)}`;
  if (reply.statusCode === undefined) return { [key("error")]: reply.error ?? "unknown error" };
  const status = jobStatus(reply);
  return { [key("statusCode")]: reply.statusCode, ...(status !== undefined ? { [key("status")]: status } : {}) };
}

function compactRecord(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
