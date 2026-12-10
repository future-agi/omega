/**
 * Validation of a graph's cycles and loop edges: one concern. Every cycle must go through a loop edge, and every loop
 * edge must declare how its loop ends (`loop.until`) and its ceiling (`loop.maxPasses`); an error names the cycle it is
 * about. A loop edge goes back to an earlier node, a node closes at most one loop, loops sit side by side or one inside
 * another. Waits, approvals and child-workflow decisions in non-nested loops read per-pass decisions; approval-gated
 * handoffs and decisions in nested loops remain forbidden in loop bodies (workflow-loop-decisions.ts). A graph without any loop edge keeps the acyclic check's message word for word.
 */
import type { AgentWorkflow, AgentWorkflowEdge, AgentWorkflowIssue } from "./workflow.js";
import {
  findWorkflowCycle, forwardWorkflowEdges, isValidMaxPasses, isWorkflowLoopEdge, MAX_WORKFLOW_LOOP_PASSES,
  shortestWorkflowPath, workflowLoopBody, workflowLoopGraph
} from "./workflow-loop-graph.js";
import { workflowLoopDecisionIssues } from "./workflow-loop-decisions.js";
import { isWorkflowShape, MAX_WORKFLOW_NESTING_DEPTH } from "./workflow-shape.js";

export interface WorkflowCycleCheck {
  readonly issues: AgentWorkflowIssue[];
  /** True when the graph has a cycle that no loop edge closes: reachability warnings are skipped, as for any cyclic graph. */
  readonly cyclic: boolean;
}

/** The cycle and loop-edge issues of `workflow`. `nodeIds` are the ids of its nodes. */
export function workflowCycleIssues(workflow: AgentWorkflow, nodeIds: ReadonlySet<string>): WorkflowCycleCheck {
  const order = workflow.nodes.map((node) => node.id);
  // A graph without local loops can still answer a descendant's generated pass key.
  const issues = scopedLoopWaitKeyIssues(workflow);
  if (!workflow.edges.some(isWorkflowLoopEdge)) {
    const cycle = findWorkflowCycle(order, workflow.edges);
    if (cycle !== undefined) issues.push({ severity: "error", path: "$.edges", message: `Workflow graph must be acyclic; cycle includes "${cycle.node}".`, nodeId: cycle.node });
    return { issues, cyclic: cycle !== undefined };
  }
  const forward = forwardWorkflowEdges(workflow).filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));
  const cyclic = forwardCycleIssues(order, forward, issues);
  workflow.edges.forEach((edge, index) => {
    if (isWorkflowLoopEdge(edge)) issues.push(...declarationIssues(edge, index, forward, nodeIds));
  });
  if (cyclic) return { issues, cyclic };
  const loops = workflow.edges.flatMap((edge, index) => {
    if (!isWorkflowLoopEdge(edge) || !nodeIds.has(edge.source) || !nodeIds.has(edge.target)) return [];
    const body = workflowLoopBody(workflow, forward, edge.source, edge.target);
    return body.includes(edge.source) ? [{ edge, index, body }] : [];
  });
  issues.push(...oneLoopPerSource(workflow), ...overlapIssues(loops), ...workflowLoopDecisionIssues(workflow, loops),
    ...loopWaitKeyIssues(workflow, loops), ...exitEdgeWarnings(workflow));
  return { issues, cyclic };
}

// Each cycle of the edges that are not loop edges, named node by node. After one is reported its closing edge is set
// aside, so the next report is another cycle (every one is a real cycle of the graph).
function forwardCycleIssues(order: readonly string[], forward: readonly AgentWorkflowEdge[], issues: AgentWorkflowIssue[]): boolean {
  let remaining = [...forward];
  let found = false;
  for (let guard = 0; guard < forward.length; guard += 1) {
    const cycle = findWorkflowCycle(order, remaining);
    if (cycle === undefined) break;
    found = true;
    const closing = cycle.edgeIds.at(-1)!;
    issues.push({
      severity: "error",
      path: "$.edges",
      message: `Workflow graph must be acyclic except through loop edges; the cycle ${cycle.path.join(" → ")} has no loop edge. ` +
        `Mark the edge that goes back ("${closing}") with loop: { until, maxPasses }.`,
      nodeId: cycle.node,
      edgeId: closing
    });
    remaining = remaining.filter((edge) => edge.id !== closing);
  }
  return found;
}

function declarationIssues(edge: AgentWorkflowEdge, index: number, forward: readonly AgentWorkflowEdge[], nodeIds: ReadonlySet<string>): AgentWorkflowIssue[] {
  const path = `$.edges[${index}].loop`;
  const error = (at: string, message: string): AgentWorkflowIssue => ({ severity: "error", path: at, message, edgeId: edge.id });
  const loop = edge.loop as unknown;
  if (typeof loop !== "object" || loop === null || Array.isArray(loop)) {
    return [error(path, `Loop edge "${edge.id}" needs loop: { until, maxPasses }.`)];
  }
  const issues: AgentWorkflowIssue[] = [];
  const declared = loop as { until?: unknown; maxPasses?: unknown };
  const closes = cycleName(edge, forward, nodeIds);
  const what = closes === undefined ? `Loop edge "${edge.id}"` : `Loop edge "${edge.id}" closes the cycle ${closes} but`;
  if (typeof declared.until !== "object" || declared.until === null || Array.isArray(declared.until)) {
    issues.push(error(`${path}.until`, `${what} ${declared.until === undefined ? "has no exit condition" : "has an exit condition that is not a condition object"}: ` +
      `set loop.until, a condition on "${edge.source}"'s output such as { path: "output.approved", equals: true }.`));
  }
  if (!isValidMaxPasses(declared.maxPasses)) {
    issues.push(error(`${path}.maxPasses`, `${what} ${declared.maxPasses === undefined ? "has no ceiling" : `has loop.maxPasses ${JSON.stringify(declared.maxPasses)}`}: ` +
      `set loop.maxPasses, the most passes, a whole number from 1 to ${MAX_WORKFLOW_LOOP_PASSES}.`));
  }
  if (edge.kind === "fallback") {
    issues.push(error(`$.edges[${index}].kind`, `Loop edge "${edge.id}" can't be a fallback edge: it is taken while loop.until does not hold.`));
  }
  if (edge.condition !== undefined || (edge.config as { condition?: unknown } | undefined)?.condition !== undefined) {
    issues.push(error(`$.edges[${index}].condition`, `Loop edge "${edge.id}" takes loop.until, not condition: it goes round while until does not hold.`));
  }
  if (closes === undefined && nodeIds.has(edge.source) && nodeIds.has(edge.target)) {
    issues.push(error(path, `Loop edge "${edge.id}" (${edge.source} → ${edge.target}) does not go back to an earlier node: "${edge.target}" cannot reach ` +
      `"${edge.source}" along the other edges. Use a plain edge, or point the loop at a node before "${edge.source}".`));
  }
  return issues;
}

/** `target → … → source → target` for a loop edge that goes back, or undefined. */
function cycleName(edge: AgentWorkflowEdge, forward: readonly AgentWorkflowEdge[], nodeIds: ReadonlySet<string>): string | undefined {
  if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) return undefined;
  const back = shortestWorkflowPath(forward, edge.target, edge.source);
  return back === undefined ? undefined : [...back, edge.target].join(" → ");
}

function oneLoopPerSource(workflow: AgentWorkflow): AgentWorkflowIssue[] {
  const bySource = new Map<string, string[]>();
  for (const edge of workflow.edges.filter(isWorkflowLoopEdge)) bySource.set(edge.source, [...(bySource.get(edge.source) ?? []), edge.id]);
  return [...bySource].filter(([, ids]) => ids.length > 1).map(([source, ids]) => ({
    severity: "error" as const,
    path: "$.edges",
    message: `Node "${source}" is the source of ${ids.length} loop edges (${ids.map((id) => `"${id}"`).join(", ")}); a node closes one loop. ` +
      "Give each loop its own deciding step.",
    nodeId: source,
    edgeId: ids[1]!
  }));
}

interface DeclaredLoop { readonly edge: AgentWorkflowEdge; readonly index: number; readonly body: readonly string[] }

// Ordinary waits also read their node id as a fallback, so both ids and configured keys must stay outside the generated
// pass-key namespace whenever this graph has a loop wait. Approvals keep their own namespace (their ids and approvalIds),
// reserved whenever this graph has a loop approval.
function loopWaitKeyIssues(workflow: AgentWorkflow, loops: readonly DeclaredLoop[]): AgentWorkflowIssue[] {
  const inLoop = (kind: string) => workflow.nodes.some((node) => node.kind === kind && loops.some((loop) => loop.body.includes(node.id)));
  const waits = inLoop("wait");
  const approvals = inLoop("approval");
  if (!waits && !approvals) return [];
  return workflow.nodes.flatMap((node, index) => {
    const keys: [string, string, string][] = [];
    const add = (field: string, key: string, kind: string) => {
      if (!keys.some(([other]) => other === field)) keys.push([field, key, kind]);
    };
    if (waits) add("id", node.id, "wait resume");
    if (approvals) add("id", node.id, "approval");
    const resumeKey = node.config?.resumeKey;
    if (waits && typeof resumeKey === "string") add("config.resumeKey", resumeKey.trim(), "wait resume");
    const approvalId = node.config?.approvalId;
    if (approvals && node.kind === "approval" && typeof approvalId === "string") add("config.approvalId", approvalId.trim(), "approval");
    return keys.filter(([, key]) => /#pass[1-9]\d*$/.test(key)).map(([field, key, kind]) => ({
      severity: "error" as const,
      path: `$.nodes[${index}].${field}`,
      message: `"${key}" ends in "#pass<N>", which is reserved for loop ${kind} keys. Rename this ${field === "id" ? "node id" : field.slice("config.".length)} ` +
        `to keep ordinary and loop ${kind === "approval" ? "approval" : "wait"} answers separate.`,
      nodeId: node.id
    }));
  });
}

interface ScopedKeyPart { readonly text: string; readonly indexed?: boolean }
interface ScopedWaitKey {
  readonly parts: readonly ScopedKeyPart[];
  readonly generated: boolean;
  readonly branch: number | undefined;
  readonly path: string;
  readonly nodeId: string;
  readonly field: string;
}

// Compare the effective metadata namespace, not just each graph's local keys. A map scope contributes
// `<id>[<index>]/`; numeric item indices are wildcards, while literal ids and resumeKeys stay literal. Waits (resume
// keys) and approvals (approval ids) are separate namespaces. Every decision in the child of a step that sits in a loop
// is generated too: the parent reads it as `<step>/<key>#pass<N>`.
function scopedLoopWaitKeyIssues(workflow: AgentWorkflow): AgentWorkflowIssue[] {
  return [...scopedLoopKeyIssues(workflow, "wait"), ...scopedLoopKeyIssues(workflow, "approval")];
}

function scopedLoopKeyIssues(workflow: AgentWorkflow, kind: "wait" | "approval"): AgentWorkflowIssue[] {
  const keyField = kind === "wait" ? "resumeKey" : "approvalId";
  const keys: ScopedWaitKey[] = [];
  const parts = (key: string): ScopedKeyPart[] => key.split("/").map((text) => ({ text }));
  const visit = (graph: AgentWorkflow, scope: readonly ScopedKeyPart[], path: string, branch: number | undefined, owner: string | undefined,
    depth: number, perPass: boolean): void => {
    const loops = workflowLoopGraph(graph);
    const hasLoopDecision = graph.nodes.some((node) => node.kind === kind && loops?.nodeLoops.has(node.id));
    graph.nodes.forEach((node, index) => {
      const nodePath = `${path}.nodes[${index}]`;
      if (node.kind === kind) {
        const configured = typeof node.config?.[keyField] === "string" ? (node.config[keyField] as string).trim() : undefined;
        const generated = perPass || loops?.nodeLoops.has(node.id) === true;
        // Same-graph suffix reservations are already reported by loopWaitKeyIssues (also for child graphs).
        const fields: [string, string][] = [];
        if (generated) fields.push([configured ? `config.${keyField}` : "id", configured || node.id]);
        else if (!hasLoopDecision) {
          fields.push(["id", node.id]);
          if (configured !== undefined) fields.push([`config.${keyField}`, configured]);
        }
        for (const [field, key] of fields) keys.push({ parts: [...scope, ...parts(key)], generated, branch, path: `${nodePath}.${field}`, nodeId: owner ?? node.id, field });
      }
      const child = node.config?.workflow;
      if ((node.kind !== "workflow" && node.kind !== "map") || depth >= MAX_WORKFLOW_NESTING_DEPTH || !isWorkflowShape(child)) return;
      const childScope = parts(node.id);
      if (node.kind === "map") childScope[childScope.length - 1] = { ...childScope.at(-1)!, indexed: true };
      visit(child as unknown as AgentWorkflow, [...scope, ...childScope], `${nodePath}.config.workflow`, branch ?? index, owner ?? node.id, depth + 1,
        perPass || loops?.nodeLoops.has(node.id) === true);
    });
  };
  visit(workflow, [], "$", undefined, undefined, 0, false);
  // A child's own validation reports collisions wholly within that branch, with its path prefixed once.
  return keys.filter((key, index) => keys.some((other, otherIndex) => key.branch !== other.branch
    && other.generated && (!key.generated || otherIndex < index) && scopedWaitKeysCollide(key, other)))
    .map((key) => ({
      severity: "error" as const,
      path: key.path,
      message: `"${key.parts.map((part) => part.text + (part.indexed ? "[<item>]" : "")).join("/")}" collides with a generated loop wait key. ` +
        `"#pass<N>" is reserved for loop ${kind === "wait" ? "wait resume" : "approval"} keys. Rename this ${key.field === "id" ? "node id" : keyField} ` +
        `to keep ordinary and loop ${kind} answers separate.`,
      nodeId: key.nodeId
    }));
}

function scopedWaitKeysCollide(key: ScopedWaitKey, generated: ScopedWaitKey): boolean {
  const pass = key.generated ? "1" : /#pass([1-9]\d*)$/.exec(key.parts.at(-1)?.text ?? "")?.[1];
  if (pass === undefined || key.parts.length !== generated.parts.length) return false;
  return key.parts.every((rawPart, index) => {
    const rawOther = generated.parts[index]!;
    const last = index === generated.parts.length - 1;
    const part = last && key.generated ? { ...rawPart, text: `${rawPart.text}#pass${pass}` } : rawPart;
    const other = last ? { ...rawOther, text: `${rawOther.text}#pass${pass}` } : rawOther;
    if (Boolean(part.indexed) === Boolean(other.indexed)) return part.text === other.text;
    const indexed = part.indexed ? part : other;
    const literal = part.indexed ? other : part;
    return literal.text.startsWith(`${indexed.text}[`) && /^(0|[1-9]\d*)\]$/.test(literal.text.slice(indexed.text.length + 1));
  });
}

function overlapIssues(loops: readonly DeclaredLoop[]): AgentWorkflowIssue[] {
  const issues: AgentWorkflowIssue[] = [];
  loops.forEach((a, i) => {
    for (const b of loops.slice(i + 1)) {
      const shared = a.body.filter((id) => b.body.includes(id));
      const nested = shared.length === a.body.length || shared.length === b.body.length;
      if (shared.length === 0 || nested || a.edge.source === b.edge.source) continue;
      issues.push({
        severity: "error",
        path: `$.edges[${b.index}].loop`,
        message: `Loops "${a.edge.id}" (${a.edge.source} → ${a.edge.target}) and "${b.edge.id}" (${b.edge.source} → ${b.edge.target}) overlap without one ` +
          `holding the other: ${shared.map((id) => `"${id}"`).join(", ")} ${shared.length === 1 ? "is" : "are"} in both. Loops may sit side by side or one inside another.`,
        edgeId: b.edge.id
      });
    }
  });
  return issues;
}

// An edge out of a loop's deciding node is matched on a pass, but a pass that goes round clears the body's outgoing
// edges before the next step is scheduled (WorkflowLoopTracker.enter). Its target therefore runs only when the edge
// matches after the loop ends. This matters for conditional edges too: a branch that matched on an earlier pass is dropped.
// An unconditional edge always matches, so it also masks fallback edges at that node.
function exitEdgeWarnings(workflow: AgentWorkflow): AgentWorkflowIssue[] {
  const loopBySource = new Map(workflow.edges.filter(isWorkflowLoopEdge).map((edge) => [edge.source, edge.id]));
  const issues: AgentWorkflowIssue[] = [];
  workflow.edges.forEach((edge, index) => {
    const loopId = loopBySource.get(edge.source);
    if (loopId === undefined || isWorkflowLoopEdge(edge) || edge.kind === "fallback" || edge.kind === "error") return;
    const condition = edge.condition ?? (edge.config as { condition?: unknown } | undefined)?.condition;
    const unconditional = condition === undefined;
    const fallbacks = unconditional ? workflow.edges.filter((other) => other.source === edge.source && other.kind === "fallback" && !isWorkflowLoopEdge(other)) : [];
    const masked = fallbacks.length === 0 ? ""
      : ` Because it always matches, ${fallbacks.length === 1 ? "the fallback edge" : "the fallback edges"} ${fallbacks.map((other) => `"${other.id}"`).join(", ")} ` +
        `${fallbacks.length === 1 ? "is" : "are"} never taken.`;
    const message = unconditional
      ? `Edge "${edge.id}" leaves "${edge.source}", which decides the loop "${loopId}", with no condition: it is taken only when the loop ends, ` +
        `because a pass that goes round clears it before "${edge.target}" runs.${masked} Make it a fallback edge to say so.`
      : `Edge "${edge.id}" leaves "${edge.source}", which decides the loop "${loopId}", with a condition: a match on a pass that goes round ` +
        `is cleared before "${edge.target}" runs, so its target runs only when this edge matches after the loop ends. ` +
        "Keep this branch outside the loop if it must run on an earlier pass.";
    issues.push({ severity: "warning", path: `$.edges[${index}]`, message, edgeId: edge.id });
  });
  return issues;
}
