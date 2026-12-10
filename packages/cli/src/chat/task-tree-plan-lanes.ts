import type { ChatTaskPlanLane, ChatTaskPlanNode, ChatTaskPlanRole } from "./task-tree-tool.js";

export const CHAT_TASK_PLAN_LANES = [
  "researcher",
  "coder",
  "society",
  "direct",
] as const satisfies readonly ChatTaskPlanLane[];

export function laneForRole(role: ChatTaskPlanRole): ChatTaskPlanLane {
  switch (role) {
    case "researcher":
      return "researcher";
    case "coder":
      return "coder";
    case "reviewer":
      return "coder";
    case "integrator":
    case "memory_steward":
    case "critic":
    case "owner":
      return "society";
  }
}

export function taskPlanLaneFromUnknown(value: unknown): ChatTaskPlanLane | undefined {
  const raw = typeof value === "string"
    ? value.toLowerCase().replace(/[\s-]+/g, "_")
    : "";
  return (CHAT_TASK_PLAN_LANES as readonly string[]).includes(raw)
    ? raw as ChatTaskPlanLane
    : undefined;
}

export function laneForPlannerNode(input: {
  readonly lane: unknown;
  readonly role: ChatTaskPlanRole;
}): ChatTaskPlanLane {
  return taskPlanLaneFromUnknown(input.lane) ?? laneForRole(input.role);
}

/**
 * A direct node is a synthesis-only coordinator decision: it runs with no tools and decides from the
 * root task and its dependencies' evidence (a dependency-less decision such as a direct-first answer
 * is valid). A node whose ROLE is executable work (researcher, coder, reviewer) and that waits on
 * nothing cannot be decided that way; the coordinator can only report it blocked, which ended the
 * drive (coordinator_blocked) on a plain "run the test, find the bug" step. Such a node takes an
 * executing lane instead. The repair runs after run_task_tree was approved, so it never widens
 * capability past the role: a reviewer goes to the read-only researcher lane, not the write-capable
 * coder lane that {@link laneForRole} picks for a planned reviewer.
 */
export function withExecutableDirectLanes(nodes: readonly ChatTaskPlanNode[]): ChatTaskPlanNode[] {
  return nodes.map((node) => {
    if (node.lane !== "direct" || node.dependsOn.length > 0) return node;
    const lane = EXECUTING_ROLE_LANES.get(node.role);
    return lane === undefined ? node : { ...node, lane };
  });
}

const EXECUTING_ROLE_LANES: ReadonlyMap<ChatTaskPlanRole, ChatTaskPlanLane> = new Map([
  ["researcher", "researcher"],
  ["coder", "coder"],
  ["reviewer", "researcher"],
]);
