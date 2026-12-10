// Where a breakpoint can go, and the entry's breakpoints between page loads: one concern, pure (storage is
// passed in). A workflow can pause before or after any root step and any step of an embedded workflow or map at
// any depth the declared graph shows open (never inside a stateless child), including before its entry or after its terminal step has run but before the workflow completes; a LangGraph bridge
// entry that describes its native graph pauses at that graph's own steps. Breakpoints are kept
// per entry in this browser, and only ones that can still fire on the graph as declared now are sent.

import { STUDIO_GRAPH_GENERIC_NODE_KIND, type StudioBreakpoints, type StudioGraphDocument } from "@omega/studio-protocol/client";

export type BreakpointSide = "before" | "after";

export interface BreakpointSet {
  readonly before: readonly string[];
  readonly after: readonly string[];
}

export const NO_BREAKPOINTS: BreakpointSet = { before: [], after: [] };

export interface BreakpointRules {
  /** Whether the node can carry breakpoints in this graph. */
  onGraph(nodeId: string): boolean;
  /** Why a breakpoint on this side of this node is not offered, or undefined when it is. */
  refusal(nodeId: string, side: BreakpointSide): string | undefined;
}

const WHERE_PAUSES_GO = "Pause points go on root steps and steps of an open embedded workflow or map";
const STATELESS_NO_PAUSES = "A workflow or map this step sits inside keeps no saved points (stateless), so it has no pause points";

type RuleGraph = Pick<StudioGraphDocument, "kind" | "nodes"> & Partial<Pick<StudioGraphDocument, "issues">> & {
  readonly breakpointDeclaration?: StudioGraphDocument;
};

type RuleNode = StudioGraphDocument["nodes"][number];

/** A "stateless" child keeps no checkpoint, so core never pauses inside it; read from the step's own config only. */
function isStateless(node: RuleNode): boolean {
  const config = Object.hasOwn(node, "config") ? node.config : null;
  return config !== null && typeof config === "object" && Object.hasOwn(config, "persistence") && config.persistence === "stateless";
}

export function breakpointRules(graph: RuleGraph | undefined): BreakpointRules {
  if (graph === undefined || !Object.hasOwn(graph, "kind")) return { onGraph: () => false, refusal: () => WHERE_PAUSES_GO };
  if (graph.kind === "bridge") return bridgeRules(graph);
  // The graph as the server declares it decides, never the view: an id it would refuse is never sent.
  const declared = Object.hasOwn(graph, "breakpointDeclaration") ? graph.breakpointDeclaration ?? graph : graph;
  // Xray retains the first node for a colliding id; neither a root nor a child card can arm it, nor any node below it.
  const collisions = new Set(Object.hasOwn(declared, "issues") ? declared.issues?.filter(issue => issue.code === "id_collision").map(issue => issue.nodeId) : []);
  const byId = new Map<string, RuleNode>();
  for (const node of declared.nodes) if (!byId.has(node.id)) byId.set(node.id, node);
  // A step is eligible at the root, or inside an open, stateful workflow or map step that is itself eligible, at any depth.
  // Xray draws nothing below a colliding node, yet core still reaches its steps: an id that one of them could also
  // produce (one starting with the colliding id) may be ambiguous to core, so it is never offered.
  const hiddenBelowCollision = (id: string) => [...collisions].some(collided => collided !== null && id.startsWith(`${collided}:`));
  // Xray also draws nothing below a closed workflow or map step, so it cannot report a collision there; core still reaches
  // those steps (unless the child is stateless), so an id one of them could also name (one starting with the closed step's
  // id) may be ambiguous to core and is never offered.
  const closedParents = declared.nodes.filter(node => (node.kind === "workflow" || node.kind === "map") && !isStateless(node)
    && !(Object.hasOwn(node, "subgraph") && node.subgraph?.expanded === true)).map(node => node.id);
  const hiddenBelowClosed = (id: string) => closedParents.some(closed => id.startsWith(`${closed}:`));
  const memo = new Map<string, boolean>();
  const eligibleId = (id: string): boolean => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    memo.set(id, false); // a parent chain that loops back is never eligible
    const node = byId.get(id);
    const parent = node === undefined || node.parentId === null ? undefined : byId.get(node.parentId);
    const result = node !== undefined && !collisions.has(id) && !hiddenBelowCollision(id) && !hiddenBelowClosed(id) && (node.parentId === null || (parent !== undefined
      && (parent.kind === "workflow" || parent.kind === "map") && !isStateless(parent)
      && Object.hasOwn(parent, "subgraph") && parent.subgraph?.expanded === true && eligibleId(parent.id)));
    memo.set(id, result);
    return result;
  };
  const eligible = new Set(declared.nodes.filter(node => eligibleId(node.id)).map(node => node.id));
  // A drawn step below a stateless workflow or map step, at any depth, is refused for that reason of its own.
  const belowStateless = (id: string): boolean => {
    const seen = new Set<string>();
    for (let node = byId.get(id); node !== undefined && node.parentId !== null && !seen.has(node.id);) {
      seen.add(node.id);
      const parent = byId.get(node.parentId);
      if (parent !== undefined && (parent.kind === "workflow" || parent.kind === "map") && isStateless(parent)) return true;
      node = parent;
    }
    return false;
  };
  return {
    onGraph: (nodeId) => eligible.has(nodeId),
    refusal: (nodeId) => eligible.has(nodeId) ? undefined : belowStateless(nodeId) ? STATELESS_NO_PAUSES : WHERE_PAUSES_GO
  };
}

const NATIVE_STEPS_ONLY = "Pause points go on the agent's own graph steps";
const BRIDGE_NEVER_PAUSES = "This agent runs as one step, so it has no pause points";

/**
 * A LangGraph bridge entry that describes its native graph pauses at that graph's own steps, the ids the server accepts
 * (runs/breakpoint-source.ts supportsStudioBreakpoints). The server draws such a graph with generic steps between
 * `__start__` and `__end__`; a bridge map drawn from the one-step envelope has none, so it offers no pause point.
 * Steps of a compiled subgraph expanded by xray (`parentId` set) are drawn but never pause: only root ids are accepted.
 */
function bridgeRules(graph: RuleGraph): BreakpointRules {
  const reserved = (id: string) => id === "__start__" || id === "__end__";
  const root = graph.nodes.filter(node => node.parentId === null);
  const described = root.length > 0 && root.every(node => reserved(node.id) || node.kind === STUDIO_GRAPH_GENERIC_NODE_KIND);
  const steps = new Set(described ? root.filter(node => !reserved(node.id)).map(node => node.id) : []);
  if (steps.size === 0) return { onGraph: () => false, refusal: () => BRIDGE_NEVER_PAUSES };
  return { onGraph: (nodeId) => steps.has(nodeId), refusal: (nodeId) => steps.has(nodeId) ? undefined : NATIVE_STEPS_ONLY };
}

export function toggleBreakpoint(set: BreakpointSet, nodeId: string, side: BreakpointSide): BreakpointSet {
  const list = set[side];
  const next = list.includes(nodeId) ? list.filter((id) => id !== nodeId) : [...list, nodeId];
  return { ...set, [side]: next };
}

/** Whether two sets pause at the same steps, in any order. */
export function sameBreakpoints(a: BreakpointSet, b: BreakpointSet): boolean {
  return (["before", "after"] as const).every((side) => a[side].length === b[side].length && a[side].every((id) => b[side].includes(id)));
}

/** Only the breakpoints that can fire on this graph; undefined when none is left. */
export function sendableBreakpoints(set: BreakpointSet, rules: BreakpointRules): StudioBreakpoints | undefined {
  const before = set.before.filter((id) => rules.refusal(id, "before") === undefined);
  const after = set.after.filter((id) => rules.refusal(id, "after") === undefined);
  return before.length === 0 && after.length === 0 ? undefined : { before, after };
}

export interface BreakpointStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const keyOf = (entryId: string) => `omega-studio-breakpoints:${entryId}`;

/** The entry's breakpoints this browser kept; none when storage is unavailable or holds something else. */
export function loadBreakpoints(storage: BreakpointStorage | undefined, entryId: string): BreakpointSet {
  try {
    const raw = storage?.getItem(keyOf(entryId));
    if (raw === null || raw === undefined) return NO_BREAKPOINTS;
    const value = JSON.parse(raw) as { before?: unknown; after?: unknown };
    const ids = (list: unknown) => (Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []);
    return { before: ids(value.before), after: ids(value.after) };
  } catch { return NO_BREAKPOINTS; }
}

export function saveBreakpoints(storage: BreakpointStorage | undefined, entryId: string, set: BreakpointSet): void {
  try { storage?.setItem(keyOf(entryId), JSON.stringify(set)); } catch { /* a private window: kept for this page only */ }
}

/** The pause in words for the run bar: "Paused before final", "Paused after route". */
export function pauseWords(pause: { readonly before?: readonly string[]; readonly after?: readonly string[] } | undefined): string | undefined {
  if (pause === undefined) return undefined;
  const parts = [
    ...((pause.before ?? []).length > 0 ? [`before ${pause.before!.join(", ")}`] : []),
    ...((pause.after ?? []).length > 0 ? [`after ${pause.after!.join(", ")}`] : [])
  ];
  return parts.length === 0 ? undefined : `Paused ${parts.join(" and ")}`;
}
