/**
 * Decisions inside loops: one concern. In a single, non-nested loop, a wait reads its answer under
 * `<resumeKey or node id>#pass<N>` and an approval its decision under `<approvalId or node id>#pass<N>`, with N from the
 * checkpointed loop tracker; neither reads the unqualified key. A `workflow` or `map` step there runs its child with the
 * answers under `<step>/<key>#pass<N>` (`<step>[<item>]/<key>#pass<N>` for a map item), and lifts the child's waits under
 * those keys. Still refused in a loop body: approval-gated handoffs (their approval is kept by the edge's id), any
 * decision in nested loops (in the graph's own loops, or in a loop of a child that runs inside a loop), and the same
 * inside a child workflow.
 *
 * Validation refuses the unsupported decisions the graph shows; the runner checks again where it reads a decision,
 * including handoff policies of agents registered with the runner rather than declared in the graph. Both checks
 * retain the existing errors for unsupported shapes.
 */
import type { AgentWorkflow, AgentWorkflowEdge, AgentWorkflowIssue, AgentWorkflowNode } from "./workflow.js";
import type { JsonObject } from "./types.js";
import { isWorkflowShape, MAX_WORKFLOW_NESTING_DEPTH } from "./workflow-shape.js";
import { workflowLoopGraph } from "./workflow-loop-graph.js";

/** A loop of a validated graph: its loop edge and its body. */
export interface WorkflowDecisionBodyLoop {
  readonly edge: AgentWorkflowEdge;
  readonly body: readonly string[];
}

/**
 * The loop a step runs in, for the runner's check: the loop edge's id, and the `workflow` and `map` steps between the
 * loop's graph and the run the step is in (`["payment"]`, `["each[0]", "inner"]`); empty when the step is in the loop's
 * own graph.
 */
export interface WorkflowDecisionLoop {
  readonly edgeId: string;
  readonly via: readonly string[];
  /** True when the parent step scoped the child's answers to its pass: waits and approvals there read plain keys. */
  readonly perPass?: boolean;
}

interface Decision {
  readonly what: "a wait step" | "an approval step" | "a handoff that requires approval";
  readonly key: string;
  /** True when a single loop around the child may read it per pass: a wait or approval outside the child's own loops. */
  readonly perPass: boolean;
}

/** Errors for every step in a loop body of `workflow` that reads a decision kept by its id; see the module comment. */
export function workflowLoopDecisionIssues(workflow: AgentWorkflow, loops: readonly WorkflowDecisionBodyLoop[]): AgentWorkflowIssue[] {
  if (loops.length === 0) return [];
  const innermost = (nodeId: string) => loops.filter((loop) => loop.body.includes(nodeId)).sort((a, b) => a.body.length - b.body.length)[0];
  const named = (loop: WorkflowDecisionBodyLoop) => `the loop "${loop.edge.id}" (${loop.edge.target} → … → ${loop.edge.source})`;
  const issues: AgentWorkflowIssue[] = [];
  workflow.nodes.forEach((node, index) => {
    const loop = innermost(node.id);
    if (loop === undefined) return;
    // Only a step in an isolated body has one unambiguous pass. Even an outer-only step is unsupported when its loop
    // contains an inner loop.
    const isolated = loops.every((other) => other === loop || !other.body.some((id) => loop.body.includes(id)));
    if ((node.kind === "wait" || node.kind === "approval") && isolated) return;
    if (node.kind === "wait" || node.kind === "approval") {
      issues.push({
        severity: "error",
        path: `$.nodes[${index}]`,
        message: `"${node.id}" is ${node.kind === "wait" ? "a wait" : "an approval"} step inside ${named(loop)}. Its answer is kept by its id, ` +
          "so every pass would reuse the first one: put the step before or after the loop.",
        nodeId: node.id,
        edgeId: loop.edge.id
      });
      return;
    }
    if (node.kind !== "workflow" && node.kind !== "map") return;
    const found = childDecisions(node.config?.workflow, node.kind === "map" ? `${node.id}[<item>]` : node.id, 1, false)
      .filter((decision) => !isolated || !decision.perPass);
    if (found.length === 0) return;
    const child = node.kind === "map" ? "the child workflow it runs for each item" : "its child workflow";
    issues.push({
      severity: "error",
      path: `$.nodes[${index}]`,
      message: `"${node.id}" is a ${node.kind} step inside ${named(loop)}, and ${child} has ${listOf(found)}. ` +
        `${found.length === 1 ? "Its answer is" : "Each answer is"} kept by its id, so every pass would reuse the first one: put the step before or after the loop.`,
      nodeId: node.id,
      edgeId: loop.edge.id
    });
  });
  const byId = new Map(workflow.nodes.map((node) => [node.id, node]));
  workflow.edges.forEach((edge, index) => {
    const loop = innermost(edge.target);
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (loop === undefined || source === undefined || target === undefined || !inlineHandoffNeedsApproval(source, target)) return;
    issues.push({
      severity: "error",
      path: `$.edges[${index}]`,
      message: `Edge "${edge.id}" hands off from agent "${agentIdOf(source)}" to agent "${agentIdOf(target)}" in "${target.id}", inside ${named(loop)}, ` +
        `and that route requires approval ("handoff:${edge.id}"). The approval is kept by the edge's id, so every pass would reuse the first one: ` +
        "put the handoff before or after the loop.",
      nodeId: target.id,
      edgeId: edge.id
    });
  });
  return issues;
}

/**
 * The runner's check, made where a decision is read: throws when `node` runs inside `loop`. `handoffEdgeId` names the
 * handoff edge whose approval `node` would read; without it `node` is a wait or approval step.
 */
export function assertNoWorkflowDecisionInLoop(loop: WorkflowDecisionLoop | undefined, node: AgentWorkflowNode, handoffEdgeId?: string): void {
  if (loop === undefined) return;
  const what = handoffEdgeId !== undefined ? `The handoff "${handoffEdgeId}" into "${node.id}" requires approval and`
    : `${node.kind === "wait" ? "Wait" : "Approval"} step "${node.id}"`;
  // The key as the top run's metadata holds it: a child run's keys sit under its step (`payment/approve`, `each[0]/approve`).
  const key = [...loop.via, handoffEdgeId !== undefined ? `handoff:${handoffEdgeId}` : decisionKey(node)].join("/");
  const via = loop.via.length === 0 ? "" : ` (by way of ${loop.via.map((step) => `"${step}"`).join(" → ")})`;
  throw new Error(`${what} runs inside the loop "${loop.edgeId}"${via}. Its decision is kept under "${key}", not per pass, so every pass ` +
    "would reuse the first one: a step that waits for a decision can't run in a loop. Put it before or after the loop.");
}

/** The loop around a child run that the step `link` names runs inside `around`; undefined outside loops. */
export function workflowChildDecisionLoop(
  around: WorkflowDecisionLoop | undefined, link: { readonly nodeId: string; readonly itemIndex?: number }
): WorkflowDecisionLoop | undefined {
  if (around === undefined) return undefined;
  return {
    edgeId: around.edgeId, via: [...around.via, link.itemIndex === undefined ? link.nodeId : `${link.nodeId}[${link.itemIndex}]`],
    ...(around.perPass === true ? { perPass: true } : {})
  };
}

// Every wait step, approval step and inline approval-gated handoff in a child workflow, its own children included, with
// the key the parent would answer it under, and whether it sits in a loop of its own (`inLoop`, any level down). The depth
// guard mirrors validation's nesting limit, which reports deeper ones.
function childDecisions(value: unknown, scope: string, depth: number, inLoop: boolean): Decision[] {
  if (!isWorkflowShape(value) || depth > MAX_WORKFLOW_NESTING_DEPTH) return [];
  const child = value as unknown as AgentWorkflow;
  const nodes = child.nodes.filter((node): node is AgentWorkflowNode => isObject(node) && typeof node.id === "string");
  const ownLoops = workflowLoopGraph(child)?.nodeLoops;
  const found: Decision[] = [];
  for (const node of nodes) {
    const looped = inLoop || ownLoops?.has(node.id) === true;
    if (node.kind === "wait") found.push({ what: "a wait step", key: `${scope}/${decisionKey(node)}`, perPass: !looped });
    else if (node.kind === "approval") found.push({ what: "an approval step", key: `${scope}/${decisionKey(node)}`, perPass: !looped });
    else if (node.kind === "workflow") found.push(...childDecisions(node.config?.workflow, `${scope}/${node.id}`, depth + 1, looped));
    else if (node.kind === "map") found.push(...childDecisions(node.config?.workflow, `${scope}/${node.id}[<item>]`, depth + 1, looped));
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const edge of child.edges) {
    if (!isObject(edge)) continue;
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (source !== undefined && target !== undefined && inlineHandoffNeedsApproval(source, target)) {
      found.push({ what: "a handoff that requires approval", key: `${scope}/handoff:${edge.id}`, perPass: false });
    }
  }
  return found;
}

// The runner's own reading of a handoff policy (handoffRoutePolicyForEdge, handoffRouteApprovalField), for a source agent
// declared in the graph: the first policy for the target's agent id decides, and it needs approval when it sets
// requireApproval: true, or sets no requireApproval and a trustLevel of review_required.
function inlineHandoffNeedsApproval(source: AgentWorkflowNode, target: AgentWorkflowNode): boolean {
  if (source.kind !== "agent" || target.kind !== "agent") return false;
  const targetAgentId = agentIdOf(target);
  const spec = source.config?.agent;
  if (agentIdOf(source) === undefined || targetAgentId === undefined || !isObject(spec) || !Array.isArray(spec.handoffPolicies)) return false;
  const policy = spec.handoffPolicies.find((item) => isObject(item) && item.toAgentId === targetAgentId);
  if (!isObject(policy)) return false;
  return policy.requireApproval === undefined ? policy.trustLevel === "review_required" : policy.requireApproval === true;
}

function agentIdOf(node: AgentWorkflowNode): string | undefined {
  const configured = node.config !== undefined && Object.hasOwn(node.config, "agentId") ? node.config.agentId : undefined;
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  const inline = node.config?.agent;
  return isObject(inline) && typeof inline.id === "string" && inline.id.trim() !== "" ? inline.id.trim() : undefined;
}

/** The key a wait step's answer (`resumeKey`) or an approval step's decision (`approvalId`) is read under; else its id. */
function decisionKey(node: AgentWorkflowNode): string {
  const configured = node.config?.[node.kind === "wait" ? "resumeKey" : "approvalId"];
  return typeof configured === "string" && configured.trim() !== "" ? configured.trim() : node.id;
}

function listOf(found: readonly Decision[]): string {
  const items = found.map((item) => `${item.what} ("${item.key}")`);
  return items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")} and ${items.at(-1)!}`;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
