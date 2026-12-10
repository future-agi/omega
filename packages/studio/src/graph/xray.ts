// Nested graphs, declared only. A `workflow` or `map` node's child graph is walked to the requested depth:
// each child node and edge gets a namespaced id (`parent:child`) and its parent's id, and keeps exactly the
// edges the child declares. No edge is drawn from a parent node into its child graph's entry: the child's
// entry ids are on the parent's `subgraph`. Below the depth the node stays collapsed with its counts and an
// `xray_depth_cut` issue. Ids that collide after namespacing are reported, never merged.

import type { AgentWorkflow, AgentWorkflowNode, JsonObject } from "@omega/core";
import type { BridgeTopology, BridgeTopologyGroup } from "@omega/studio-adapter-bridge";
import { studioFingerprint } from "./fingerprint.js";
import {
  STUDIO_GRAPH_NAMESPACE_SEPARATOR,
  type StudioGraphEdge, type StudioGraphIssue, type StudioGraphNode, type StudioGraphSubgraph
} from "@omega/studio-protocol";

/** Core's validation refuses graphs nested deeper than 16 levels, so no xray beyond that can expand more. */
export const STUDIO_MAX_XRAY_DEPTH = 16;

export interface StudioXrayResult {
  readonly nodes: StudioGraphNode[];
  readonly edges: StudioGraphEdge[];
  readonly issues: StudioGraphIssue[];
}

/** The child graph a `workflow` or `map` node runs, when it declares one. */
export function childGraphOf(node: AgentWorkflowNode): AgentWorkflow | undefined {
  if (node.kind !== "workflow" && node.kind !== "map") return undefined;
  const child = node.config?.workflow as unknown;
  if (child === null || typeof child !== "object" || Array.isArray(child)) return undefined;
  const graph = child as Partial<AgentWorkflow>;
  return typeof graph.id === "string" && Array.isArray(graph.nodes) && Array.isArray(graph.edges) ? graph as AgentWorkflow : undefined;
}

/** How deep the declaration nests: 0 without workflow or map nodes. */
export function nestingDepth(workflow: AgentWorkflow): number {
  let deepest = 0;
  for (const node of workflow.nodes) {
    const child = childGraphOf(node);
    if (child !== undefined) deepest = Math.max(deepest, 1 + nestingDepth(child));
  }
  return deepest;
}

export function totalNodeCount(workflow: AgentWorkflow): number {
  return workflow.nodes.reduce((sum, node) => {
    const child = childGraphOf(node);
    return sum + 1 + (child === undefined ? 0 : totalNodeCount(child));
  }, 0);
}

export function namespacedId(parentId: string | null, localId: string): string {
  return parentId === null ? localId : `${parentId}${STUDIO_GRAPH_NAMESPACE_SEPARATOR}${localId}`;
}

/** Walks `workflow` and its child graphs down to `xray` levels. */
export function expandStudioGraph(workflow: AgentWorkflow, xray: number, fingerprintOf: (node: AgentWorkflowNode) => string): StudioXrayResult {
  const result: StudioXrayResult = { nodes: [], edges: [], issues: [] };
  const depthLimit = Math.min(Math.max(0, xray), STUDIO_MAX_XRAY_DEPTH);
  walk(workflow, null, 0, "$", depthLimit, xray, fingerprintOf, result, new Set(), new Set());
  return result;
}

function walk(
  workflow: AgentWorkflow, parentId: string | null, depth: number, path: string, limit: number, requested: number,
  fingerprintOf: (node: AgentWorkflowNode) => string, out: StudioXrayResult, nodeIds: Set<string>, edgeIds: Set<string>
): void {
  workflow.nodes.forEach((node, index) => {
    const id = namespacedId(parentId, node.id);
    const nodePath = `${path}.nodes[${index}]`;
    if (nodeIds.has(id)) {
      out.issues.push(issue("error", "id_collision", nodePath, `Node id "${id}" is used twice once nested ids are namespaced.`, id, null));
      return;
    }
    nodeIds.add(id);
    const child = childGraphOf(node);
    const expanded = child !== undefined && depth < limit;
    out.nodes.push({
      id, localId: node.id, parentId, depth, kind: node.kind,
      label: node.label ?? null, description: node.description ?? null,
      config: declaredConfig(node), fingerprint: fingerprintOf(node),
      subgraph: child === undefined ? null : subgraph(node, child, id, expanded)
    });
    if (child === undefined) return;
    if (expanded) {
      walk(child, id, depth + 1, `${nodePath}.config.workflow`, limit, requested, fingerprintOf, out, nodeIds, edgeIds);
      return;
    }
    out.issues.push(issue("info", "xray_depth_cut", nodePath,
      `The ${node.kind} graph "${child.name}" of node "${id}" is collapsed at xray=${requested}: ` +
      `${totalNodeCount(child)} nested nodes are not shown. Ask for xray=${depth + 1} or more to expand it.`, id, null));
  });
  workflow.edges.forEach((edge, index) => {
    const id = namespacedId(parentId, edge.id);
    if (edgeIds.has(id)) {
      out.issues.push(issue("error", "id_collision", `${path}.edges[${index}]`, `Edge id "${id}" is used twice once nested ids are namespaced.`, null, id));
      return;
    }
    edgeIds.add(id);
    out.edges.push({
      id, localId: edge.id, parentId,
      source: namespacedId(parentId, edge.source), target: namespacedId(parentId, edge.target),
      kind: edge.kind ?? null, label: edge.label ?? null, condition: edge.condition ?? null, config: edge.config ?? null,
      ...(edge.loop === undefined ? {} : { loop: edge.loop })
    });
  });
}

/**
 * A Python LangGraph bridge entry's sanitized topology (`bridgeTopology`), walked to `xray` levels the way
 * LangGraph's get_graph(xray=N) expands compiled subgraph nodes. Its ids are already LangGraph's qualified
 * xray ids (`parent:child`). A node with a drawable compiled subgraph stays a generic step whose `subgraph`
 * carries the child's counts (`workflow`/`map` kinds would offer Omega child-run controls a LangGraph step cannot
 * serve); the adapter leaves an undrawable subgraph out, so that node has no `subgraph`.
 * `available` is the real nesting depth (the adapter bounds it at 8).
 */
export function expandBridgeTopology(graph: BridgeTopology, xray: number): StudioXrayResult & { readonly available: number } {
  const result: StudioXrayResult = { nodes: [], edges: [], issues: [] };
  const depthLimit = Math.min(Math.max(0, xray), STUDIO_MAX_XRAY_DEPTH);
  walkBridge(graph, null, 0, "$.graph", depthLimit, xray, result);
  return { ...result, available: bridgeDepth(graph.groups) };
}

type BridgeGraph = Pick<BridgeTopologyGroup, "nodes" | "edges" | "groups">;

function bridgeDepth(groups: readonly BridgeTopologyGroup[] | undefined): number {
  return (groups ?? []).reduce((deepest, group) => Math.max(deepest, 1 + bridgeDepth(group.groups)), 0);
}

function bridgeTotal(group: BridgeTopologyGroup): number {
  return group.nodes.length + (group.groups ?? []).reduce((sum, child) => sum + bridgeTotal(child), 0);
}

function walkBridge(graph: BridgeGraph, parentId: string | null, depth: number, path: string, limit: number, requested: number, out: StudioXrayResult): void {
  const groups = new Map((graph.groups ?? []).map((group, index) => [group.id, { group, index }]));
  const prefix = parentId === null ? "" : `${parentId}${STUDIO_GRAPH_NAMESPACE_SEPARATOR}`;
  graph.nodes.forEach((node, index) => {
    const localId = node.id.slice(prefix.length);
    const found = groups.get(node.id);
    const expanded = found !== undefined && depth < limit;
    out.nodes.push({
      id: node.id, localId, parentId, depth,
      kind: localId === "__start__" ? "input" : localId === "__end__" ? "output" : "node",
      label: node.label, description: null, config: null, fingerprint: studioFingerprint(node),
      subgraph: found === undefined ? null : bridgeSubgraph(node.label, found.group, expanded)
    });
    if (found === undefined) return;
    const groupPath = `${path}.groups[${found.index}]`;
    if (expanded) {
      walkBridge(found.group, node.id, depth + 1, groupPath, limit, requested, out);
      return;
    }
    out.issues.push(issue("info", "xray_depth_cut", `${path}.nodes[${index}]`,
      `The compiled subgraph of node "${node.id}" is collapsed at xray=${requested}: ` +
      `${bridgeTotal(found.group)} nested nodes are not shown. Ask for xray=${depth + 1} or more to expand it.`, node.id, null));
  });
  graph.edges.forEach((edge, index) => {
    const localId = `edge.${index}`;
    out.edges.push({ id: namespacedId(parentId, localId), localId, parentId, source: edge.source, target: edge.target,
      kind: edge.conditional ? "conditional" : "next", label: edge.label, condition: null, config: null });
  });
}

function bridgeSubgraph(name: string, group: BridgeTopologyGroup, expanded: boolean): StudioGraphSubgraph {
  const start = `${group.id}${STUDIO_GRAPH_NAMESPACE_SEPARATOR}__start__`, end = `${group.id}${STUDIO_GRAPH_NAMESPACE_SEPARATOR}__end__`;
  return {
    workflowId: group.id, name, mode: "workflow", expanded,
    nodeCount: group.nodes.length, edgeCount: group.edges.length, totalNodeCount: bridgeTotal(group),
    entryNodeIds: group.nodes.some(node => node.id === start) ? [start] : [],
    outputNodeId: group.nodes.some(node => node.id === end) ? end : null
  };
}

function subgraph(node: AgentWorkflowNode, child: AgentWorkflow, id: string, expanded: boolean): StudioGraphSubgraph {
  return {
    workflowId: child.id, name: child.name, mode: node.kind === "map" ? "map" : "workflow", expanded,
    nodeCount: child.nodes.length, edgeCount: child.edges.length, totalNodeCount: totalNodeCount(child),
    entryNodeIds: (child.entryNodeIds ?? []).map((entry) => namespacedId(id, entry)),
    outputNodeId: child.outputNodeId === undefined ? null : namespacedId(id, child.outputNodeId)
  };
}

/** The node's own config; a child graph is described by `subgraph` instead of repeated here. */
function declaredConfig(node: AgentWorkflowNode): JsonObject | null {
  if (node.config === undefined) return null;
  if (childGraphOf(node) === undefined) return node.config;
  const { workflow: _child, ...rest } = node.config;
  return rest;
}

function issue(
  severity: StudioGraphIssue["severity"], code: StudioGraphIssue["code"], path: string, message: string, nodeId: string | null, edgeId: string | null
): StudioGraphIssue {
  return { severity, code, path, message, nodeId, edgeId };
}
