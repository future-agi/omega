// The graph document of an entry, projected from its declaration on each request: the module's own
// nodes, edges and conditions (nested graphs through xray.ts), core's validation warnings, and
// fingerprints. A workflow or team projects its graph; an agent projects as its one node.

import { validateAgentWorkflow, type AgentSpec, type AgentWorkflow } from "@omega/core";
import { bridgeTopology, isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import {
  STUDIO_BRIDGE_COMMAND_INPUT_METADATA_KEY, STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS, STUDIO_GRAPH_DOCUMENT_PROTOCOL, StudioProtocolError,
  type StudioGraphDocument, type StudioGraphIssue, type StudioGraphNode
} from "@omega/studio-protocol";
import type { StudioEntryBody, StudioProjectEntry, StudioToolDeclaration } from "../project/types.js";
import { entryFingerprint, nodeFingerprint, studioFingerprint } from "./fingerprint.js";
import { expandBridgeTopology, expandStudioGraph, nestingDepth, STUDIO_MAX_XRAY_DEPTH } from "./xray.js";

/** Parses `?xray=`: absent is 0, `true` is every level, otherwise a non-negative integer. */
export function parseXray(value: string | null): number {
  if (value === null || value === "" || value === "false") return 0;
  if (value === "true") return STUDIO_MAX_XRAY_DEPTH;
  if (!/^(0|[1-9][0-9]?)$/.test(value)) {
    throw new StudioProtocolError("invalid_request", `xray must be true or a depth from 0 to 99, got ${JSON.stringify(value)}`, 400, { parameter: "xray" });
  }
  return Number(value);
}

export function projectStudioGraph(entry: StudioProjectEntry, body: StudioEntryBody, xray: number): StudioGraphDocument {
  const fingerprint = entryFingerprint(entry.kind, body);
  // An unconstrained agent has no declared control-flow graph. Its UI shows the observed event log instead.
  if (entry.kind === "omega-agent") return {
    protocol: STUDIO_GRAPH_DOCUMENT_PROTOCOL, entryId: entry.id, kind: entry.kind, static: true, workflowId: body.workflow?.id ?? null,
    name: entry.label, fingerprint, entryNodeIds: [], outputNodeId: null, xray: { requested: xray, available: 0 },
    nodes: [], edges: [], issues: []
  };
  // Foreign topology is display data only: never validate or execute it as an AgentWorkflow.
  if (entry.kind === "bridge" && body.workflow !== undefined && isBridgeWorkflow(body.workflow)
    && body.workflow.metadata?.bridgeFramework === "langgraph") {
    const graph = bridgeTopology(body.workflow.metadata.bridgeGraph);
    if (graph !== undefined) {
      const expanded = expandBridgeTopology(graph, xray);
      return {
        protocol: STUDIO_GRAPH_DOCUMENT_PROTOCOL, entryId: entry.id, kind: entry.kind, static: true, workflowId: body.workflow.id,
        name: body.workflow.name, fingerprint, entryNodeIds: graph.nodes.some(node => node.id === "__start__") ? ["__start__"] : [],
        outputNodeId: graph.nodes.some(node => node.id === "__end__") ? "__end__" : null,
        ...commandInputOf(body.workflow.metadata),
        xray: { requested: xray, available: expanded.available },
        nodes: expanded.nodes, edges: expanded.edges, issues: expanded.issues
      };
    }
  }
  if (body.workflow !== undefined) return projectWorkflow(entry, body, body.workflow, xray, fingerprint);
  const agent = body.agent!;
  return {
    protocol: STUDIO_GRAPH_DOCUMENT_PROTOCOL, entryId: entry.id, kind: entry.kind, static: true, workflowId: null,
    name: agent.name, fingerprint, entryNodeIds: [agent.id], outputNodeId: null,
    xray: { requested: xray, available: 0 },
    nodes: [agentNode(agent, body.tools)], edges: [], issues: []
  };
}

/** `commandInput` for the graph document: the bridge metadata's own field, kept only when it is the one known value. */
function commandInputOf(metadata: object | undefined): { readonly commandInput?: typeof STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS } {
  if (metadata === undefined || !Object.hasOwn(metadata, STUDIO_BRIDGE_COMMAND_INPUT_METADATA_KEY)) return {};
  const value = (metadata as Record<string, unknown>)[STUDIO_BRIDGE_COMMAND_INPUT_METADATA_KEY];
  return value === STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS ? { commandInput: STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS } : {};
}

function projectWorkflow(entry: StudioProjectEntry, body: StudioEntryBody, workflow: AgentWorkflow, xray: number, fingerprint: string): StudioGraphDocument {
  const agents = new Map(body.agents.map((agent) => [agent.id, agent]));
  const tools = new Map(body.tools.map((tool) => [tool.name, tool]));
  const expanded = expandStudioGraph(workflow, xray, (node) => nodeFingerprint(node, agents, tools));
  return {
    protocol: STUDIO_GRAPH_DOCUMENT_PROTOCOL, entryId: entry.id, kind: entry.kind, static: true, workflowId: workflow.id,
    name: workflow.name, fingerprint, entryNodeIds: [...(workflow.entryNodeIds ?? [])], outputNodeId: workflow.outputNodeId ?? null,
    xray: { requested: xray, available: nestingDepth(workflow) },
    nodes: expanded.nodes, edges: expanded.edges,
    issues: [...validationIssues(workflow), ...expanded.issues]
  };
}

/** Core's own findings; errors never reach here (an entry with one fails to load), warnings and infos do. */
function validationIssues(workflow: AgentWorkflow): StudioGraphIssue[] {
  return validateAgentWorkflow(workflow).map((item) => ({
    severity: item.severity, code: "validation", path: item.path, message: item.message,
    nodeId: item.nodeId ?? null, edgeId: item.edgeId ?? null
  }));
}

function agentNode(agent: AgentSpec, tools: readonly StudioToolDeclaration[]): StudioGraphNode {
  const config = { agentId: agent.id, model: agent.model, tools: tools.map((tool) => tool.name) };
  return {
    id: agent.id, localId: agent.id, parentId: null, depth: 0, kind: "agent", label: agent.name,
    description: agent.description ?? null, config, fingerprint: studioFingerprint({ agent, tools }), subgraph: null
  };
}
