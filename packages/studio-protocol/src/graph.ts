import type { AgentWorkflow } from "@omega/core/workflow";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, type JsonObject } from "./json.js";
import { isStudioLoopDeclaration, type StudioLoopDeclaration } from "./loops.js";

export interface StudioGraph {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly entryNodeIds: readonly string[];
  readonly outputNodeId?: string;
  readonly nodes: AgentWorkflow["nodes"];
  readonly edges: AgentWorkflow["edges"];
  readonly metadata?: AgentWorkflow["metadata"];
}

export function graphFromWorkflow(workflow: AgentWorkflow): StudioGraph {
  return {
    id: workflow.id,
    name: workflow.name,
    ...(workflow.version === undefined ? {} : { version: workflow.version }),
    entryNodeIds: [...(workflow.entryNodeIds ?? [])],
    ...(workflow.outputNodeId === undefined ? {} : { outputNodeId: workflow.outputNodeId }),
    nodes: workflow.nodes,
    edges: workflow.edges,
    ...(workflow.metadata === undefined ? {} : { metadata: workflow.metadata })
  };
}

export function parseStudioGraph(value: unknown): StudioGraph {
  if (!isJsonObject(value)) {
    throw new StudioProtocolError("invalid_graph", "graph must be a JSON object");
  }
  assertKeys(value, ["id", "name", "version", "entryNodeIds", "outputNodeId", "nodes", "edges", "metadata"]);
  if (!nonEmpty(value.id) || !nonEmpty(value.name)) {
    throw new StudioProtocolError("invalid_graph", "graph id and name must be non-empty strings");
  }
  if (value.version !== undefined && typeof value.version !== "string") throw invalid("graph version must be a string");
  if (!Array.isArray(value.entryNodeIds) || !value.entryNodeIds.every(nonEmpty)) throw invalid("graph entryNodeIds must be an array of non-empty strings");
  if (value.outputNodeId !== undefined && !nonEmpty(value.outputNodeId)) throw invalid("graph outputNodeId must be a non-empty string");
  if (!Array.isArray(value.nodes) || !value.nodes.every(isNode)) throw invalid("graph nodes must contain only valid node objects");
  if (!Array.isArray(value.edges) || !value.edges.every(isEdge)) throw invalid("graph edges must contain only valid edge objects");
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) throw invalid("graph metadata must be a JSON object");
  return value as unknown as StudioGraph;
}

function isNode(value: unknown): boolean {
  if (!isJsonObject(value) || !onlyKeys(value, ["id", "kind", "label", "description", "config"])) return false;
  if (!nonEmpty(value.id) || !["input", "agent", "tool", "decision", "wait", "approval", "output", "workflow", "map"].includes(String(value.kind))) return false;
  if (value.label !== undefined && typeof value.label !== "string") return false;
  if (value.description !== undefined && typeof value.description !== "string") return false;
  return value.config === undefined || isJsonObject(value.config);
}

function isEdge(value: unknown): boolean {
  if (!isJsonObject(value) || !onlyKeys(value, ["id", "source", "target", "kind", "label", "condition", "config", "loop"]) || !nonEmpty(value.id) || !nonEmpty(value.source) || !nonEmpty(value.target)) return false;
  if (value.loop !== undefined && !isStudioLoopDeclaration(value.loop)) return false;
  if (value.kind !== undefined && !["next", "branch", "fallback", "error"].includes(String(value.kind))) return false;
  if (value.label !== undefined && typeof value.label !== "string") return false;
  if (value.config !== undefined && !isJsonObject(value.config)) return false;
  if (value.condition !== undefined && !isCondition(value.condition)) return false;
  return true;
}

function isCondition(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  if (Object.keys(value).some((key) => !["path", "equals", "exists", "truthy", "not"].includes(key))) return false;
  if (value.path !== undefined && typeof value.path !== "string") return false;
  if (value.equals !== undefined && !isJsonValueObject(value.equals)) return false;
  return (value.exists === undefined || typeof value.exists === "boolean") &&
    (value.truthy === undefined || typeof value.truthy === "boolean") &&
    (value.not === undefined || typeof value.not === "boolean");
}

function isJsonValueObject(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValueObject);
  if (!isJsonObject(value)) return false;
  return Object.values(value).every(isJsonValueObject);
}

function assertKeys(value: JsonObject, keys: readonly string[]): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown !== undefined) throw invalid(`graph contains unknown field ${unknown}`);
}

function onlyKeys(value: JsonObject, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function invalid(message: string): StudioProtocolError {
  return new StudioProtocolError("invalid_graph", message);
}

// ---------------------------------------------------------------------------------------------------------
// The graph document (`studio-graph/1`) of `GET /studio/v1/entries/{entryId}/graph?xray=N`: exactly the nodes,
// edges and conditions the entry declares, never an inferred edge. A `workflow` or `map` node's child graph
// is expanded to `xray` levels under namespaced ids (`parent:child`); below that it stays collapsed with
// its counts, and an `xray_depth_cut` issue names it.
//
// Graphs from other frameworks (a LangGraph graph, STUDIO-10X §13.1 "Generic graph node and conditional edge") use
// three more words, which an Omega graph never declares: a `node` step (any function: LangGraph's nodes are code, so
// the document cannot say more than its name); a `conditional` edge, chosen by the source's routing function, whose
// `label` is the routing result that selects it (the path-map key) and whose `condition` stays null, because the
// condition is code; and an `observed` edge, the one edge the document holds that no declaration drew: a run was
// seen to take it (a LangGraph `Command(goto=…)` with no declared path), and it says so.

export const STUDIO_GRAPH_DOCUMENT_PROTOCOL = "studio-graph/1" as const;
/** The graph document's own field naming the Command input an entry takes (LangGraph entries only). */
export const STUDIO_GRAPH_COMMAND_INPUT_FIELD = "commandInput" as const;
/** The one value it takes: Send targets and key-value update pairs. Any other value counts as absent. */
export const STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS = "send-pairs-v1" as const;
/** The bridge entry's workflow metadata key the studio server copies into `commandInput` (only the one value above). */
export const STUDIO_BRIDGE_COMMAND_INPUT_METADATA_KEY = "bridgeCommandInput" as const;
/** Joins a parent node id and a child node id in a namespaced id. */
export const STUDIO_GRAPH_NAMESPACE_SEPARATOR = ":" as const;

/** A generic step of another framework's graph (any function): no Omega graph declares it. */
export const STUDIO_GRAPH_GENERIC_NODE_KIND = "node" as const;
/** An edge chosen by its source's routing function (a LangGraph conditional edge): no Omega graph declares it. */
export const STUDIO_GRAPH_CONDITIONAL_EDGE_KIND = "conditional" as const;
/** Every node kind a graph document may carry: core's, then the generic one. */
export const STUDIO_GRAPH_NODE_KINDS = ["input", "agent", "tool", "decision", "wait", "approval", "output", "workflow", "map", STUDIO_GRAPH_GENERIC_NODE_KIND] as const;
/** Every edge kind a graph document may carry: core's, then the conditional one. */
export const STUDIO_GRAPH_EDGE_KINDS = ["next", "branch", "fallback", "error", STUDIO_GRAPH_CONDITIONAL_EDGE_KIND] as const;

/** An Omega workflow node kind or an opaque function node from another framework. */
export type StudioGraphNodeKind = AgentWorkflow["nodes"][number]["kind"] | typeof STUDIO_GRAPH_GENERIC_NODE_KIND;
/** An Omega workflow edge kind or an edge selected by a foreign routing function. */
export type StudioGraphEdgeKind = NonNullable<AgentWorkflow["edges"][number]["kind"]> | typeof STUDIO_GRAPH_CONDITIONAL_EDGE_KIND;
export type StudioGraphCondition = NonNullable<AgentWorkflow["edges"][number]["condition"]>;

export interface StudioGraphSubgraph {
  readonly workflowId: string;
  readonly name: string;
  /** `workflow` runs the child once; `map` runs it once per item of a list. */
  readonly mode: "workflow" | "map";
  readonly expanded: boolean;
  /** Nodes and edges of the child graph itself. */
  readonly nodeCount: number;
  readonly edgeCount: number;
  /** Nodes of the child graph and of every graph nested in it. */
  readonly totalNodeCount: number;
  /** Namespaced ids, also when collapsed. */
  readonly entryNodeIds: readonly string[];
  readonly outputNodeId: string | null;
}

export interface StudioGraphNode {
  /** Namespaced: `research:fetch` is node `fetch` of the child graph of node `research`. */
  readonly id: string;
  readonly localId: string;
  /** The `workflow` or `map` node whose child graph holds this node; `null` at the top level. */
  readonly parentId: string | null;
  readonly depth: number;
  readonly kind: StudioGraphNodeKind;
  readonly label: string | null;
  readonly description: string | null;
  /** The declared config; for `workflow` and `map` nodes without its child graph, which `subgraph` describes. */
  readonly config: JsonObject | null;
  readonly fingerprint: string;
  readonly subgraph: StudioGraphSubgraph | null;
}

export interface StudioGraphEdge {
  readonly id: string;
  readonly localId: string;
  readonly parentId: string | null;
  readonly source: string;
  readonly target: string;
  /** As declared; core treats an edge without a kind as `next`. */
  readonly kind: StudioGraphEdgeKind | null;
  readonly label: string | null;
  readonly condition: StudioGraphCondition | null;
  readonly config: JsonObject | null;
  /** On a loop edge only: its exit condition and ceiling, as declared (loops.ts). */
  readonly loop?: StudioLoopDeclaration;
  /** Only on an edge a run was seen to take that no declaration drew (see the head of this section); never false. */
  readonly observed?: true;
}

/**
 * Checks a graph document's three framework words (the rest of the document is checked by its JSON Schema): every node
 * kind and edge kind is one a document may carry, a `conditional` edge names the routing result that selects it in
 * its `label` and carries no `condition` (the condition is code), and `observed` is only ever `true`. Refused with
 * `invalid_graph` naming the node or edge.
 */
export function assertStudioGraphWords(document: { readonly nodes: readonly unknown[]; readonly edges: readonly unknown[] }): void {
  const nodeKinds: readonly string[] = STUDIO_GRAPH_NODE_KINDS;
  const edgeKinds: readonly string[] = STUDIO_GRAPH_EDGE_KINDS;
  for (const node of document.nodes) {
    const { id, kind } = isJsonObject(node) ? node : {};
    if (typeof kind !== "string" || !nodeKinds.includes(kind)) throw invalid(`graph node ${JSON.stringify(id)} has kind ${JSON.stringify(kind)}, which a graph document does not carry`);
  }
  for (const edge of document.edges) {
    const fields = isJsonObject(edge) ? edge : {};
    const { id, kind, label, condition, observed } = fields;
    if (kind !== null && kind !== undefined && (typeof kind !== "string" || !edgeKinds.includes(kind))) {
      throw invalid(`graph edge ${JSON.stringify(id)} has kind ${JSON.stringify(kind)}, which a graph document does not carry`);
    }
    if (kind === STUDIO_GRAPH_CONDITIONAL_EDGE_KIND && (typeof label !== "string" || label.trim() === "")) {
      throw invalid(`conditional edge ${JSON.stringify(id)} needs a label: the routing result that selects it`);
    }
    if (kind === STUDIO_GRAPH_CONDITIONAL_EDGE_KIND && condition !== null && condition !== undefined) {
      throw invalid(`conditional edge ${JSON.stringify(id)} carries a condition: its routing function decides, so condition is null`);
    }
    if (Object.hasOwn(fields, "observed") && observed !== true) throw invalid(`graph edge ${JSON.stringify(id)} has observed ${JSON.stringify(observed)}: it is true or absent`);
  }
}

export type StudioGraphIssueCode = "validation" | "xray_depth_cut" | "id_collision";

export interface StudioGraphIssue {
  readonly severity: "error" | "warning" | "info";
  readonly code: StudioGraphIssueCode;
  readonly path: string;
  readonly message: string;
  readonly nodeId: string | null;
  readonly edgeId: string | null;
}

export interface StudioGraphDocument {
  readonly protocol: typeof STUDIO_GRAPH_DOCUMENT_PROTOCOL;
  readonly entryId: string;
  readonly kind: string;
  /** Projected from the declaration, before any run. */
  readonly static: true;
  readonly workflowId: string | null;
  readonly name: string;
  /** `sha256:` over the canonical JSON of the declaration (graph, child graphs, carried agents and tools). */
  readonly fingerprint: string;
  readonly entryNodeIds: readonly string[];
  readonly outputNodeId: string | null;
  /** Present only on a bridged LangGraph entry that takes Send targets and update pairs in a resume Command. */
  readonly commandInput?: typeof STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS;
  /** The depth asked for, and the deepest nesting the declaration has. */
  readonly xray: { readonly requested: number; readonly available: number };
  readonly nodes: readonly StudioGraphNode[];
  readonly edges: readonly StudioGraphEdge[];
  readonly issues: readonly StudioGraphIssue[];
}
