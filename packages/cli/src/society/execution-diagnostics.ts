import { createHash } from "node:crypto";
import { verifySocietyCriterionReceipt, type JsonObject, type SocietyNodeDiagnosticInput, type SocietyTreeResult } from "@omega/core";
import type { UsageTotals } from "./usage-counter.js";

/**
 * How a diagnostic's usage relates to member runs on a separately owned runtime (a fixed society's
 * `workerExecutor`): `same-wrapper` when there were none, `observed` when the runner reported its model responses'
 * usage and the society usage ledger counted it (SOC-S2), `not-observed` when it reported none.
 */
export type SocietyNestedRuntimeUsage = "same-wrapper" | "observed" | "not-observed";

/** The label for a turn: with no member runner `same-wrapper`, else `observed` once the runner reported usage. */
export function societyNestedRuntimeUsage(hasMemberRunner: boolean, runnerReported: boolean): SocietyNestedRuntimeUsage {
  return !hasMemberRunner ? "same-wrapper" : runnerReported ? "observed" : "not-observed";
}

export const SOCIETY_EXECUTION_DIAGNOSTIC_PROTOCOL = "omega-society-execution-diagnostic/v0";
export const SOCIETY_EXECUTION_DIAGNOSTIC_MAX_BYTES = 32_768;
const MAX_NODES = 32;
const MAX_MEMBERS = 128;
const MAX_CRITERIA = 128;
const MAX_REFS = 256;
const MAX_DEPENDENCIES = 32;
const MEMBER_STATES = new Set(["pending", "claimed", "running", "done", "degraded", "failed", "redelegated"]);
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Preserve bounded identifiers exactly. An unsafe identifier is a digest, never a colliding truncated ID. */
function id(value: string): string {
  return regExpTest(/^[a-zA-Z0-9_.:-]{1,160}$/, value) && !value.startsWith("sha256:") ? value : `sha256:${digest(value)}`;
}
function count(value: number): number | null { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
interface NodeProjection {
  readonly node: JsonObject;
  readonly members: readonly JsonObject[];
  readonly criteria: readonly JsonObject[];
  readonly omittedMembers: number;
  readonly omittedCriteria: number;
  readonly invalidReceipts: number;
}

/** Diagnostic only. No field in this projection is consumed by completion or criterion verification. */
export function createSocietyExecutionRecorder() {
  let runId: string | undefined;
  let sealed = false;
  let foreignObservations = 0;
  let omittedNodeObservations = 0;
  const nodes = new Map<string, NodeProjection>();

  const observe = (input: SocietyNodeDiagnosticInput): void => {
    if (sealed) return;
    runId ??= input.runId;
    if (input.runId !== runId || (input.runResult !== undefined && input.runResult.societyId !== input.nodeId)) {
      foreignObservations += 1;
      return;
    }
    const previous = nodes.get(input.nodeId);
    if (previous === undefined && nodes.size >= MAX_NODES) { omittedNodeObservations += 1; return; }
    const node: JsonObject = { ...(previous?.node ?? {}), nodeId: id(input.nodeId), phase: input.phase,
      ...(input.parentId !== undefined ? { parentId: id(input.parentId) } : {}),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}) };
    if (input.runResult === undefined) {
      nodes.set(input.nodeId, previous !== undefined ? { ...previous, node } : {
        node: { ...node, canonicalResult: "unavailable" }, members: [], criteria: [],
        omittedMembers: 0, omittedCriteria: 0, invalidReceipts: 0,
      });
      return;
    }
    const result = input.runResult;
    const planId = result.orchestrationReceipt.planId;
    Object.assign(node, { canonicalResult: "present", runStatus: result.status, planId: id(planId),
      traceId: id(result.trace.id), orchestrationReceiptId: id(result.orchestrationReceipt.receiptId),
      orchestrationStatus: result.orchestrationReceipt.status, attempts: count(result.totalAttempts),
      memberStates: result.subtaskExecution === undefined ? "unavailable" : "present" });
    const lanes = result.subtaskExecution ?? [];
    const members: JsonObject[] = lanes.slice(0, MAX_MEMBERS).filter((lane) => MEMBER_STATES.has(lane.state)).map((lane) => ({
      subtaskId: id(lane.subtaskId), memberId: id(lane.assignee), status: lane.state, attempts: count(lane.attempts),
      dependsOn: lane.dependsOn.slice(0, MAX_DEPENDENCIES).map(id), omittedDependencies: Math.max(0, lane.dependsOn.length - MAX_DEPENDENCIES),
    }));
    const criteria: JsonObject[] = [];
    let invalidReceipts = 0;
    const receipts = result.criterionVerificationReceipts ?? [];
    for (const receipt of receipts.slice(0, MAX_CRITERIA)) {
      if (!verifySocietyCriterionReceipt(receipt) || receipt.societyId !== input.nodeId) { invalidReceipts += 1; continue; }
      criteria.push({ receiptId: receipt.receiptId, subtaskId: id(receipt.subtaskId), memberId: id(receipt.assignee),
        attempt: receipt.attempt, status: receipt.status, criterionSha256: receipt.criterionSha256,
        artifactSha256: receipt.artifactSha256, evidenceSha256: receipt.evidenceSha256,
        evidence: receipt.evidence.map((ref) => ({ toolResultId: id(ref.toolResultId), toolName: id(ref.toolName), resultSha256: ref.resultSha256 })) });
    }
    nodes.set(input.nodeId, { node, members, criteria,
      omittedMembers: lanes.length - members.length,
      omittedCriteria: Math.max(0, receipts.length - MAX_CRITERIA), invalidReceipts });
  };

  const observeTree = (tree: SocietyTreeResult): void => {
    const visited = new Set<SocietyTreeResult["rootResult"]>();
    const visit = (nodeId: string, result: SocietyTreeResult["rootResult"], parentId?: string): void => {
      if (visited.has(result) || visited.size >= MAX_NODES) { omittedNodeObservations += 1; return; }
      visited.add(result);
      const priorOutcome = nodes.get(nodeId)?.node.outcome;
      observe({ runId: tree.runId, nodeId, ...(parentId !== undefined ? { parentId } : {}), phase: "terminal",
        outcome: priorOutcome === "canceled" ? "canceled" : result.succeeded ? "succeeded" : "failed", runResult: result.runResult });
      let inspected = 0;
      for (const [childId, child] of result.subResults) {
        if (visited.size >= MAX_NODES) { omittedNodeObservations += result.subResults.size - inspected; break; }
        inspected += 1;
        visit(childId, child, nodeId);
      }
    };
    visit(tree.rootNode.id, tree.rootResult);
  };

  const snapshot = (outcome: "returned" | "failed" | "deadline", usage?: UsageTotals, nestedRuntime: SocietyNestedRuntimeUsage = "same-wrapper"): JsonObject => {
    const omitted = { nodeObservations: omittedNodeObservations, members: 0, criteria: 0, evidenceRefs: 0,
      invalidReceipts: 0, foreignObservations, byteLimited: false };
    let memberCount = 0; let criterionCount = 0; let refCount = 0;
    const projected: JsonObject[] = [];
    for (const value of nodes.values()) {
      const members = value.members.slice(0, Math.max(0, MAX_MEMBERS - memberCount));
      memberCount += members.length;
      omitted.members += value.omittedMembers + value.members.length - members.length;
      const criteria = value.criteria.slice(0, Math.max(0, MAX_CRITERIA - criterionCount)).map((row) => {
        const evidence = row.evidence as JsonObject[];
        const retained = evidence.slice(0, Math.max(0, MAX_REFS - refCount));
        refCount += retained.length; omitted.evidenceRefs += evidence.length - retained.length;
        return { ...row, evidence: retained };
      });
      criterionCount += criteria.length;
      omitted.criteria += value.omittedCriteria + value.criteria.length - criteria.length;
      omitted.invalidReceipts += value.invalidReceipts;
      projected.push({ ...value.node, members, criteria });
    }
    const result: JsonObject = { protocol: SOCIETY_EXECUTION_DIAGNOSTIC_PROTOCOL, outcome,
      ...(runId !== undefined ? { runId: id(runId) } : {}), nodes: projected, omitted,
      ...(usage !== undefined ? { usage: { scope: "cli-provider-wrapper", inputTokens: count(usage.inputTokens),
        outputTokens: count(usage.outputTokens), billingComplete: false,
        nestedRuntime } } : {}) };
    while (Buffer.byteLength(JSON.stringify(result), "utf8") > SOCIETY_EXECUTION_DIAGNOSTIC_MAX_BYTES) {
      omitted.byteLimited = true;
      const last = projected.at(-1);
      if (last === undefined) break;
      const criteria = last.criteria as JsonObject[];
      const members = last.members as JsonObject[];
      if (criteria.length > 0) {
        const row = criteria.pop()!; omitted.criteria += 1;
        omitted.evidenceRefs += (row.evidence as JsonObject[]).length;
      } else if (members.length > 0) { members.pop(); omitted.members += 1; }
      else { projected.pop(); omitted.nodeObservations += 1; }
    }
    return result;
  };
  return { observe, observeTree, snapshot, close: () => { sealed = true; } };
}

export type SocietyExecutionRecorder = ReturnType<typeof createSocietyExecutionRecorder>;

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest } from "../own-fields.js";
