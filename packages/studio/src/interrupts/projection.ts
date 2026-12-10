// Which pauses a run waits at now: one concern, pure. A run waiting at a `waiting` checkpoint has one pause
// per approval core derives from it (`workflowRunApprovalRequests`) and one per recorded wait (including
// scoped child waits); a run paused at a breakpoint has one pause for that breakpoint. A LangGraph run behind
// the bridge that waits at interrupt() has one wait per interrupt, and one breakpoint at a compiled breakpoint
// (langgraph-pause.ts). Nothing is inferred from the graph but an older wait's declared `config.answerSchema`
// (the shape its answer must have) and the node's label.

import {
  workflowRunApprovalRequests, workflowRunBreakpointPause,
  type AgentWorkflowNode, type AgentWorkflowStepResult, type JsonObject, type JsonValue, type WorkflowRunRecord
} from "@omega/core";
import { STUDIO_GRAPH_NAMESPACE_SEPARATOR, STUDIO_INTERRUPT_DECISIONS_BY_KIND } from "@omega/studio-protocol";
import type { WorkflowApprovalRequest } from "@omega/core";
import type { StudioInterruptProjection } from "./interrupt-store.js";
import { langGraphPauseMarker, langGraphPauses, type LangGraphPause } from "./langgraph-pause.js";

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

/** The pauses a stored run waits at now; empty when it does not wait (or is paused for no breakpoint). */
export function interruptsOfRecord(record: WorkflowRunRecord): StudioInterruptProjection[] {
  if (record.status !== "waiting") return [];
  const nodes = new Map(record.workflow.nodes.map((node) => [node.id, node]));
  const pause = workflowRunBreakpointPause(record.run);
  if (pause !== undefined) {
    const nodeId = pause.before[0] ?? pause.after[0] ?? pause.nextNodeIds[0] ?? "";
    const checkpoint = record.run.checkpoints.find((item) => item.id === pause.checkpointId);
    return [{
      runId: record.id, workflowId: record.workflowId, kind: "breakpoint", nodeId, label: labelOf(nodes.get(nodeId)),
      key: pause.checkpointId, checkpointId: pause.checkpointId, reason: pause.reason, input: null, answerSchema: null,
      breakpoint: { before: [...pause.before], after: [...pause.after], nextNodeIds: [...pause.nextNodeIds] },
      expiresAt: null, since: checkpoint?.createdAt ?? record.updatedAt
    }];
  }
  const approvals: StudioInterruptProjection[] = workflowRunApprovalRequests(record).map((request) => ({
    runId: record.id, workflowId: record.workflowId, kind: "approval", nodeId: request.nodeId,
    label: request.label ?? labelOf(nodes.get(request.nodeId)), key: request.approvalId, checkpointId: request.checkpointId,
    approvalBinding: request.id, reason: request.reason, input: request.input, answerSchema: null, breakpoint: null, expiresAt: request.expiresAt ?? null,
    since: request.checkpointCreatedAt, ...approvalRowDecisionFields(record, request)
  }));
  return [...approvals, ...waitsOf(record, nodes)];
}

// A map or subworkflow step with multiple waits records all of them under `pending`, including the first.
function waitsOf(record: WorkflowRunRecord, nodes: ReadonlyMap<string, AgentWorkflowNode>): StudioInterruptProjection[] {
  const checkpoint = record.run.checkpoints.at(-1);
  if (checkpoint === undefined || checkpoint.phase !== "waiting") return [];
  const steps = record.run.steps.filter((step) =>
    step.status === "waiting" && step.superstep === checkpoint.superstep && checkpoint.nextNodeIds.includes(step.nodeId));
  return latestPerNode(steps).flatMap((step) => {
    const waiting = step.waiting;
    const graphPauses = langGraphPauses(record.workflow, waiting, checkpoint.id, langGraphPauseMarker(checkpoint));
    if (graphPauses.length > 0) return graphPauses.map((pause) => langGraphRow(record, step, pause, checkpoint, nodes, graphPauses.length));
    if (!isObject(waiting)) return [];
    const states = Array.isArray(waiting.pending) ? waiting.pending.filter(isObject) : [waiting];
    const node = nodes.get(step.nodeId);
    return states.filter(waiting => waiting.kind === "wait").map(waiting => {
      const child = liftedChild(step.nodeId, node, waiting);
      return {
        runId: record.id, workflowId: record.workflowId, kind: "wait" as const, nodeId: step.nodeId,
        // A lifted wait reports its own step's label; the row keeps the parent's and names the child beside it.
        label: child === undefined ? text(ownField(waiting, "label")) ?? labelOf(node) : labelOf(node),
        ...(child === undefined ? {} : { childNodeId: child.nodeId, childLabel: text(ownField(waiting, "label")) ?? labelOf(child.node) }),
        key: text(waiting.resumeKey) ?? step.nodeId, checkpointId: checkpoint.id,
        reason: text(waiting.reason) ?? "Workflow is waiting for external input.", input: (waiting.input ?? null) as JsonValue,
        answerSchema: waitSchema(child === undefined ? node : child.node, waiting), breakpoint: null,
        expiresAt: text(waiting.expiresAt) ?? null, since: checkpoint.createdAt
      };
    });
  });
}

const ownField = (value: JsonObject, key: string): JsonValue | undefined => (Object.hasOwn(value, key) ? value[key] : undefined);

function waitSchema(node: AgentWorkflowNode | undefined, waiting: JsonObject): JsonObject | null {
  if (Object.hasOwn(waiting, "answerSchema")) return isObject(waiting.answerSchema) ? waiting.answerSchema : null;
  // Older lifted waits carry only a path (liftedChild walks it to the waiting step's declaration).
  const config = node?.kind === "wait" ? node.config : undefined;
  return isObject(config) && Object.hasOwn(config, "answerSchema") && isObject(config.answerSchema) ? config.answerSchema : null;
}

const REASON_NODE_IDS = 5;

// A LangGraph pause behind the bridge: an interrupt is a wait whose input is the value it asked with (its answer schema
// is the interrupt's response_schema when it declared one, else none); a compiled breakpoint is a breakpoint at the node it paused before or after.
function langGraphRow(
  record: WorkflowRunRecord, step: AgentWorkflowStepResult, pause: LangGraphPause,
  checkpoint: { readonly id: string; readonly createdAt: string }, nodes: ReadonlyMap<string, AgentWorkflowNode>, count: number
): StudioInterruptProjection {
  const common = { runId: record.id, workflowId: record.workflowId, key: pause.key, checkpointId: checkpoint.id, answerSchema: null,
    expiresAt: null, since: checkpoint.createdAt };
  if (pause.kind === "breakpoint") {
    // Every pending node by its graph id (`parent:child` inside a subgraph); the row sits on the root node that holds the subgraph.
    const ids = pause.nodes.map((id) => [...pause.path, id].join(STUDIO_GRAPH_NAMESPACE_SEPARATOR));
    const nodeId = pause.path[0] ?? pause.node;
    const child = pause.path.length === 0 ? {} : { childNodeId: [...pause.path, pause.node].join(STUDIO_GRAPH_NAMESPACE_SEPARATOR), childLabel: null };
    // The reason names at most 5 ids; the lists below stay complete.
    const named = ids.length > REASON_NODE_IDS ? `${ids.slice(0, REASON_NODE_IDS).join(", ")} and ${ids.length - REASON_NODE_IDS} more` : ids.join(", ");
    return { ...common, kind: "breakpoint", nodeId, label: labelOf(nodes.get(nodeId)), ...child, reason: `The graph paused ${pause.when} ${named}.`,
      input: null, breakpoint: { before: pause.when === "before" ? ids : [], after: pause.when === "after" ? ids : [],
        nextNodeIds: pause.when === "before" ? ids : [], ...(pause.listed ? { listed: true } : {}) } };
  }
  const name = labelOf(nodes.get(step.nodeId)) ?? step.nodeId;
  return { ...common, kind: "wait", nodeId: step.nodeId, label: pause.id === null || count === 1 ? labelOf(nodes.get(step.nodeId)) : `${name} · ${pause.id}`,
    reason: "The graph called interrupt() and waits for the value to resume with.", input: pause.value, breakpoint: null,
    answerSchema: pause.responseSchema ?? null };
}

function latestPerNode(steps: readonly AgentWorkflowStepResult[]): AgentWorkflowStepResult[] {
  const byNode = new Map<string, AgentWorkflowStepResult>();
  for (const step of steps) byNode.set(step.nodeId, step);
  return [...byNode.values()];
}

function labelOf(node: AgentWorkflowNode | undefined): string | null {
  return node?.label ?? null;
}

// An approval row may narrow its kind's verbs, and can expose its editable input and normalized policy.
function approvalRowDecisionFields(
  record: WorkflowRunRecord, request: Pick<WorkflowApprovalRequest, "id" | "approvalId" | "checkpointId" | "nodeId" | "input">
): Pick<StudioInterruptProjection, "decisions" | "allowedDecisions" | "inputSchema"> {
  const rules = approvalRules({ ...request, key: request.approvalId, approvalBinding: request.id }, record.workflow, record);
  const decisions = approvalDecisions(rules);
  const all = STUDIO_INTERRUPT_DECISIONS_BY_KIND.approval;
  const unrestricted = decisions.length === all.length && decisions.every((decision, index) => decision === all[index]);
  const inputSchema = approvalEditSchema(rules);
  return {
    ...(unrestricted ? {} : { decisions }),
    ...(rules.allowed === undefined ? {} : { allowedDecisions: rules.allowed }),
    ...(inputSchema === undefined ? {} : { inputSchema })
  };
}

import { approvalDecisions, approvalEditSchema, approvalRules, liftedChild } from "./approval-rules.js";
