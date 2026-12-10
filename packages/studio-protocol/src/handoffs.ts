// Handoffs (an Omega-only view): one concern, an entry's handoff routes and a run's delegations. The routes are
// projected from the agent specs (`handoffs` and `handoffPolicies`) on each request
// (`GET /studio/v1/entries/{entryId}/handoffs`): one route per pair of agent nodes the specs connect, locked where a
// policy says `requireApproval: true`, or sets no `requireApproval` and a `trustLevel` of `review_required`. While a run
// executes, each `agent.task.delegated` its workflow records (a
// runtime trace event) reaches the run's durable log as a Studio event of kind `studio.handoff` (in the `events` and
// `debug` stream modes, never `custom`), and `foldStudioHandoffs` puts every delegation on its route, once (a
// delegation is its task id).
//
// Browser-safe: no Node or `@omega/core` imports.

import { isJsonObject } from "./json.js";

export const STUDIO_HANDOFFS_PROTOCOL = "studio-handoffs/1" as const;
/** The kind of the Studio event a delegation is stored as (its `metadata` is the `StudioHandoffDelegation`). */
export const STUDIO_HANDOFF_EVENT_KIND = "studio.handoff";

/** What a route's policy declares (`HandoffRoutePolicy`): labels the runner records; its approval and limits are elsewhere. */
export interface StudioHandoffPolicy {
  readonly purpose: string | null;
  readonly trustLevel: string | null;
  readonly trustDomain: string | null;
  readonly escalationAgentId: string | null;
  readonly expectedEvidence: readonly string[];
}

/** One declared route between two agent nodes of the entry's graph. */
export interface StudioHandoffRoute {
  /** `<fromNodeId>-><toNodeId>`. */
  readonly id: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly fromAgentId: string;
  readonly toAgentId: string;
  /** Where the source agent's spec declares it. */
  readonly declaredIn: ReadonlyArray<"handoffs" | "handoffPolicies">;
  /**
   * The policy says `requireApproval: true`, or sets no `requireApproval` and a `review_required` trust level: the target
   * waits for an approval under `handoff:<edge id>`.
   */
  readonly requireApproval: boolean;
  readonly policy: StudioHandoffPolicy | null;
  /** Workflow edges from the source node to the target node (a run delegates along these). */
  readonly edgeIds: readonly string[];
}

/** An agent of the entry, as its spec declares it (the About tab). */
export interface StudioHandoffAgent {
  readonly agentId: string;
  readonly name: string;
  readonly model: string;
  readonly description: string | null;
  readonly instructions: string;
  /** The nodes that run it. */
  readonly nodeIds: readonly string[];
  /** The tools it may call; null when its spec names none (every registered tool is offered). */
  readonly tools: readonly string[] | null;
  /** Every agent it may hand off to, in declaration order (some may not be on this graph). */
  readonly handoffs: readonly string[];
}

/** A route the specs declare to an agent this graph does not run. */
export interface StudioHandoffElsewhere {
  readonly fromAgentId: string;
  readonly toAgentId: string;
  readonly requireApproval: boolean;
}

/** A workflow edge into an agent node: the edges a run records delegations on. */
export interface StudioHandoffEdge {
  readonly id: string;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
}

export interface StudioHandoffGraph {
  readonly protocol: typeof STUDIO_HANDOFFS_PROTOCOL;
  readonly entryId: string;
  readonly routes: readonly StudioHandoffRoute[];
  readonly agents: readonly StudioHandoffAgent[];
  readonly elsewhere: readonly StudioHandoffElsewhere[];
  readonly edges: readonly StudioHandoffEdge[];
}

/** One end of a delegation: an agent (`agentId`), or a node that is not one (the input, a tool). */
export interface StudioHandoffParty {
  readonly kind: string;
  readonly agentId: string | null;
  readonly name: string | null;
}

/** One `agent.task.delegated` of a run's own graph, as the runner recorded it. */
export interface StudioHandoffDelegation {
  readonly protocol: typeof STUDIO_HANDOFFS_PROTOCOL;
  readonly kind: "delegated";
  readonly taskId: string;
  readonly workflowRunId: string;
  readonly edgeId: string | null;
  readonly targetNodeId: string | null;
  readonly from: StudioHandoffParty;
  readonly to: StudioHandoffParty;
  readonly objective: string | null;
  /** `handoff_route_approval` when the route required an approval. */
  readonly approvalRequirements: readonly string[];
  readonly timestamp: string;
}

/** The delegation an `events` mode frame carries, validated; undefined for any other frame or a malformed one. */
export function studioHandoffDelegationOfFrame(frame: { readonly mode: string; readonly data: unknown }): StudioHandoffDelegation | undefined {
  if (frame.mode !== "events" || !isRecord(frame.data) || frame.data.kind !== STUDIO_HANDOFF_EVENT_KIND) return undefined;
  return parseStudioHandoffDelegation(frame.data.metadata);
}

export function parseStudioHandoffDelegation(value: unknown): StudioHandoffDelegation | undefined {
  if (!isJsonObject(value) || value.protocol !== STUDIO_HANDOFFS_PROTOCOL || value.kind !== "delegated") return undefined;
  const { taskId, workflowRunId, edgeId, targetNodeId, from, to, objective, approvalRequirements, timestamp } = value;
  if (!text(taskId) || !text(workflowRunId) || !nullableText(edgeId) || !nullableText(targetNodeId) || !nullableText(objective)) return undefined;
  if (typeof timestamp !== "string" || !Array.isArray(approvalRequirements) || !approvalRequirements.every(text)) return undefined;
  const source = party(from);
  const target = party(to);
  if (source === undefined || target === undefined) return undefined;
  return {
    protocol: STUDIO_HANDOFFS_PROTOCOL, kind: "delegated", taskId, workflowRunId, edgeId: edgeId as string | null,
    targetNodeId: targetNodeId as string | null, from: source, to: target, objective: objective as string | null,
    approvalRequirements: approvalRequirements as string[], timestamp
  };
}

function party(value: unknown): StudioHandoffParty | undefined {
  if (!isRecord(value) || !text(value.kind) || !nullableText(value.agentId) || !nullableText(value.name)) return undefined;
  return { kind: value.kind, agentId: value.agentId as string | null, name: value.name as string | null };
}

/** A route with the delegations a run made along it. */
export interface StudioHandoffRouteFold {
  readonly route: StudioHandoffRoute;
  readonly delegations: readonly StudioHandoffDelegation[];
}

export interface StudioHandoffFold {
  readonly routes: readonly StudioHandoffRouteFold[];
  /** Agent-to-agent delegations along an edge no declared route covers. */
  readonly offRoute: readonly StudioHandoffDelegation[];
  /** Delegations from a node that is not an agent (the input) or along an edge this graph does not have. */
  readonly other: number;
}

/**
 * Puts each delegation on its route: the workflow edge it names gives its source and target nodes, and the route
 * between those nodes gets it. A task id already folded is skipped, so a delegation is drawn once however many
 * times a stream replays it.
 */
export function foldStudioHandoffs(graph: StudioHandoffGraph, delegations: Iterable<StudioHandoffDelegation>): StudioHandoffFold {
  const edges = new Map(graph.edges.map((edge) => [edge.id, edge]));
  const agentNodes = new Set(graph.agents.flatMap((agent) => agent.nodeIds));
  const byPair = new Map(graph.routes.map((route) => [`${route.fromNodeId}->${route.toNodeId}`, [] as StudioHandoffDelegation[]]));
  const offRoute: StudioHandoffDelegation[] = [];
  const seen = new Set<string>();
  let other = 0;
  for (const delegation of delegations) {
    if (seen.has(delegation.taskId)) continue;
    seen.add(delegation.taskId);
    const edge = delegation.edgeId === null ? undefined : edges.get(delegation.edgeId);
    if (edge === undefined || !agentNodes.has(edge.sourceNodeId) || !agentNodes.has(edge.targetNodeId)) { other += 1; continue; }
    const on = byPair.get(`${edge.sourceNodeId}->${edge.targetNodeId}`);
    if (on === undefined) offRoute.push(delegation);
    else on.push(delegation);
  }
  return { routes: graph.routes.map((route) => ({ route, delegations: byPair.get(route.id) ?? [] })), offRoute, other };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const nullableText = (value: unknown): boolean => value === null || typeof value === "string";
