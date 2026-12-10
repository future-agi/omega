import type { ChatTaskPlan, ChatTaskPlanNode } from "./task-tree-tool.js";
import {
  organismEntryFallbackPlan,
  type OrganismEntryFallbackPlanInput,
} from "./task-tree-plan-fallback.js";

/** Every node Omega adds to a planner's plan is labelled with this prefix and the reason. */
export const OMEGA_ADDED_NODE_PREFIX = "added by Omega: " as const;

/**
 * Where a plan node came from. A node the planner returned has no `addedByOmega`; a node Omega added
 * (the organism-entry coverage of a request about Omega) carries `added by Omega: <why>`. The label
 * travels with the node in the plan, the dispatch receipt and every receipt parsed back from it; such a
 * node seeds parallel teams only as one of Omega's own workstream steps on Omega's own workstream plan.
 */
export interface ChatTaskPlanNodeOrigin {
  readonly addedByOmega?: string;
}

const ADDED_NODE_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^capabilities(?:-\d+)?$/u, "maps Omega's own capability stack for a request about Omega"],
  [/^runtime-organs(?:-\d+)?$/u, "maps Omega's runtime organs (tool forge, realtime, session continuity) for a request about Omega"],
  [/^external-research(?:-\d+)?$/u, "gathers current outside context the plan did not cover"],
  [/^inspect(?:-\d+)?$/u, "inspects the context before the planned work"],
  [/^implement(?:-\d+)?$/u, "adds the implementation lane the request calls for"],
  [/^review(?:-\d+)?$/u, "reviews the lanes' evidence before the final answer"],
  [/^coordinate(?:-\d+)?$/u, "records a coordinator decision over the lanes' evidence"],
  [/^integrate(?:-\d+)?$/u, "joins the lanes' evidence into one final answer"],
  [/-workstream(?:-\d+)?$/u, "a workstream of Omega's organism-entry contract for a request about Omega"],
];

/** Why Omega added a node with this id, for its `added by Omega: <why>` label. */
export function omegaAddedNodeReason(nodeId: string): string {
  return ADDED_NODE_REASONS.find(([pattern]) => pattern.test(nodeId))?.[1] ??
    "Omega's organism-entry coverage for a request about Omega";
}

/** The node's `added by Omega: <why>` label, or `undefined` for a node the planner made. */
export function omegaAddedNodeLabel(node: ChatTaskPlanNode): string | undefined {
  const value = (node as ChatTaskPlanNode & ChatTaskPlanNodeOrigin).addedByOmega;
  return typeof value === "string" && value.startsWith(OMEGA_ADDED_NODE_PREFIX) ? value : undefined;
}

/**
 * Labels every node of `final` that is not one of the planner's own nodes in `planned` (same id and
 * title: a node of Omega's replacement plan that only shares an id is Omega's) as `added by Omega: <why>`.
 */
export function labelOmegaAddedPlanNodes(planned: ChatTaskPlan, final: ChatTaskPlan): ChatTaskPlan {
  if (final.mode !== "tree") return final;
  const plannerTitles = new Map(planned.mode === "tree" ? planned.nodes.map((node) => [node.id, node.title] as const) : []);
  let changed = false;
  const nodes = final.nodes.map((node): ChatTaskPlanNode => {
    if (plannerTitles.get(node.id) === node.title || omegaAddedNodeLabel(node) !== undefined) return node;
    changed = true;
    const labelled: ChatTaskPlanNode & ChatTaskPlanNodeOrigin = {
      ...node,
      addedByOmega: `${OMEGA_ADDED_NODE_PREFIX}${omegaAddedNodeReason(node.id)}`,
    };
    return labelled;
  });
  return changed ? { ...final, nodes } : final;
}

/**
 * The routed (`organism_entry`) plan the dispatcher receives, with each node Omega added labelled
 * `added by Omega: <why>`:
 *   - a request about Omega itself (`taskTreeRequestConcernsOmega`, or a run the turn's routing handed
 *     Omega's workstream contract) gets Omega's coverage: the contract plans, capability map, organs, lane mix;
 *   - any other request keeps the planner's tree exactly as planned. When the planner returns no tree,
 *     it gets the generic fallback tree (inspect, then integrate, with research, implement, review or
 *     coordinate nodes when its signals call for them, each labelled) and none of Omega's own nodes.
 */
export function organismEntryPlanWithOrigins(input: OrganismEntryFallbackPlanInput): ChatTaskPlan {
  return labelOmegaAddedPlanNodes(input.plan, organismEntryFallbackPlan(input));
}

/**
 * Receives the plan a task-tree run is about to dispatch: after planning and Omega's additions, before
 * any lane starts. Line-mode chat prints it ({@link formatTaskTreePlanBeforeDispatch}).
 */
export type TaskTreePlanObserver = (plan: ChatTaskPlan) => void;

/**
 * The plan a run is about to dispatch, as line-mode chat prints it before any lane starts: one line per
 * node (id, lane, title and the nodes it waits on), and under every node Omega added its
 * `added by Omega: <why>` label. A single-path plan prints nothing.
 */
export function formatTaskTreePlanBeforeDispatch(plan: ChatTaskPlan): string {
  if (plan.mode !== "tree" || plan.nodes.length === 0) return "";
  const added = plan.nodes.filter((node) => omegaAddedNodeLabel(node) !== undefined).length;
  const steps = `${plan.nodes.length} step${plan.nodes.length === 1 ? "" : "s"}`;
  const lines = ["", `  plan: ${steps}${added > 0 ? `, ${added} added by Omega` : ""}`];
  for (const node of plan.nodes) {
    const waits = node.dependsOn.length > 0 ? ` (after ${node.dependsOn.join(", ")})` : "";
    lines.push(`    ${node.id}  ${node.lane}  ${node.title}${waits}`);
    const label = omegaAddedNodeLabel(node);
    if (label !== undefined) lines.push(`      ${label}`);
  }
  lines.push("");
  return lines.join("\n");
}
