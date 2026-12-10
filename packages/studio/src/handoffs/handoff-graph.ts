// An entry's handoff routes, projected from its agent specs on each request: one concern, pure. For each agent node
// of the entry's own graph (nested graphs are not searched), every agent its spec names in `handoffs` or in a
// `handoffPolicies` entry is a route to each node that runs that agent, locked when the policy says
// `requireApproval: true`, or sets no `requireApproval` and a `trustLevel` of `review_required` (the runner then makes
// the target wait for an approval under `handoff:<edge id>`). A
// target the graph does not run is listed under `elsewhere`. Only what the specs declare; nothing is inferred.

import type { AgentSpec, AgentWorkflow, AgentWorkflowNode, HandoffRoutePolicy } from "@omega/core";
import {
  STUDIO_HANDOFFS_PROTOCOL,
  type StudioHandoffAgent, type StudioHandoffElsewhere, type StudioHandoffGraph, type StudioHandoffPolicy, type StudioHandoffRoute
} from "@omega/studio-protocol";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";

interface AgentNode {
  readonly nodeId: string;
  readonly spec: AgentSpec;
}

export function projectStudioHandoffs(entry: StudioProjectEntry, body: StudioEntryBody): StudioHandoffGraph {
  const workflow = body.workflow;
  if (workflow === undefined) {
    const agent = body.agent!;
    return {
      protocol: STUDIO_HANDOFFS_PROTOCOL, entryId: entry.id, routes: [], edges: [],
      agents: [about(agent, [])], elsewhere: targetsOf(agent).map((toAgentId) => elsewhereRoute(agent, toAgentId))
    };
  }
  const nodes = agentNodes(workflow, body.agents);
  const nodesOf = new Map<string, string[]>();
  for (const node of nodes) nodesOf.set(node.spec.id, [...(nodesOf.get(node.spec.id) ?? []), node.nodeId]);
  const routes: StudioHandoffRoute[] = [];
  const elsewhere = new Map<string, StudioHandoffElsewhere>();
  for (const from of nodes) {
    for (const toAgentId of targetsOf(from.spec)) {
      const targets = (nodesOf.get(toAgentId) ?? []).filter((nodeId) => nodeId !== from.nodeId);
      if (targets.length === 0) elsewhere.set(`${from.spec.id}->${toAgentId}`, elsewhereRoute(from.spec, toAgentId));
      for (const toNodeId of targets) routes.push(route(workflow, from, toNodeId, toAgentId));
    }
  }
  const agentIds = [...new Set(nodes.map((node) => node.spec.id))];
  return {
    protocol: STUDIO_HANDOFFS_PROTOCOL, entryId: entry.id, routes,
    agents: agentIds.map((id) => about(nodes.find((node) => node.spec.id === id)!.spec, nodesOf.get(id) ?? [])),
    elsewhere: [...elsewhere.values()],
    edges: workflow.edges.filter((edge) => nodes.some((node) => node.nodeId === edge.target))
      .map((edge) => ({ id: edge.id, sourceNodeId: edge.source, targetNodeId: edge.target }))
  };
}

/** The graph's agent nodes with their specs: the node's inline spec (a team's), else the entry's agent of that id. */
function agentNodes(workflow: AgentWorkflow, agents: readonly AgentSpec[]): AgentNode[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return workflow.nodes.flatMap((node) => {
    if (node.kind !== "agent") return [];
    const spec = inlineSpec(node) ?? (typeof node.config?.agentId === "string" ? byId.get(node.config.agentId) : undefined);
    return spec === undefined ? [] : [{ nodeId: node.id, spec }];
  });
}

function inlineSpec(node: AgentWorkflowNode): AgentSpec | undefined {
  const inline = node.config?.agent;
  if (inline === null || typeof inline !== "object" || Array.isArray(inline)) return undefined;
  const spec = inline as unknown as AgentSpec;
  return typeof spec.id === "string" && typeof spec.instructions === "string" ? spec : undefined;
}

/** Every agent a spec may hand off to, in declaration order: `handoffs` first, then policies' targets. */
function targetsOf(spec: AgentSpec): string[] {
  return [...new Set([...(spec.handoffs ?? []), ...(spec.handoffPolicies ?? []).map((policy) => policy.toAgentId)])];
}

function policyOf(spec: AgentSpec, toAgentId: string): HandoffRoutePolicy | undefined {
  return spec.handoffPolicies?.find((policy) => policy.toAgentId === toAgentId);
}

function route(workflow: AgentWorkflow, from: AgentNode, toNodeId: string, toAgentId: string): StudioHandoffRoute {
  const policy = policyOf(from.spec, toAgentId);
  const declaredIn: Array<"handoffs" | "handoffPolicies"> = [];
  if (from.spec.handoffs?.includes(toAgentId) === true) declaredIn.push("handoffs");
  if (policy !== undefined) declaredIn.push("handoffPolicies");
  return {
    id: `${from.nodeId}->${toNodeId}`, fromNodeId: from.nodeId, toNodeId, fromAgentId: from.spec.id, toAgentId, declaredIn,
    requireApproval: needsApproval(policy), policy: policy === undefined ? null : policyView(policy),
    edgeIds: workflow.edges.filter((edge) => edge.source === from.nodeId && edge.target === toNodeId).map((edge) => edge.id)
  };
}

function elsewhereRoute(spec: AgentSpec, toAgentId: string): StudioHandoffElsewhere {
  return { fromAgentId: spec.id, toAgentId, requireApproval: needsApproval(policyOf(spec, toAgentId)) };
}

/** Whether the runner holds the route for an approval: `requireApproval: true`, or, without it, a `review_required` trust level. */
function needsApproval(policy: HandoffRoutePolicy | undefined): boolean {
  if (policy === undefined) return false;
  return policy.requireApproval === undefined ? policy.trustLevel === "review_required" : policy.requireApproval === true;
}

function policyView(policy: HandoffRoutePolicy): StudioHandoffPolicy {
  return {
    purpose: policy.purpose ?? null, trustLevel: policy.trustLevel ?? null, trustDomain: policy.trustDomain ?? null,
    escalationAgentId: policy.escalationAgentId ?? null, expectedEvidence: [...(policy.expectedEvidence ?? [])]
  };
}

function about(spec: AgentSpec, nodeIds: readonly string[]): StudioHandoffAgent {
  return {
    agentId: spec.id, name: spec.name, model: spec.model, description: spec.description ?? null, instructions: spec.instructions,
    nodeIds: [...nodeIds], tools: spec.tools === undefined ? null : [...spec.tools], handoffs: targetsOf(spec)
  };
}
