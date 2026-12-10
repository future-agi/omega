import type { CapabilityInstructionInput } from "./types.js";
import { omegaTaskDistributionInventory } from "../task-distribution-catalog.js";
import { omegaTaskTreeCoreInventory } from "../task-tree-core-catalog.js";

export function taskTreeRoutingInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  const taskTree = omegaTaskTreeCoreInventory(names);
  const distribution = omegaTaskDistributionInventory(names);
  const hasRun = taskTree.organismEntrypoints.includes("run_task_tree");
  const hasDispatchDrive = taskTree.organismEntrypoints.includes("dispatch_task_tree") &&
    taskTree.organismEntrypoints.includes("drive_task_tree");
  const lines: string[] = [];

  if (hasRun) {
    lines.push(
      "Escalate to `run_task_tree` for complex work with dependency-shaped signals: multi-file implementation, " +
      "research plus coding, tests or verification, parallel/backgroundable subtasks, roadmap/handoff work, or " +
      "anything likely to need more than one independent work lane. Pass concise `complexitySignals` so the tree " +
      "can route background lanes, direct coordinator nodes, and elastic society nodes intentionally.",
    );
  } else if (hasDispatchDrive) {
    lines.push(
      "Escalate complex dependency-shaped work into `dispatch_task_tree` followed by `drive_task_tree` when the " +
      "one-call runner is unavailable; pass the dispatch receipt forward instead of re-planning or doing manual " +
      "single-agent choreography.",
    );
  }

  if (taskTree.coreTools.includes("drive_task_tree")) {
    lines.push(
      "After any task-tree receipt exists, continue with `drive_task_tree` using `latest:true` or `receiptId` until " +
      "it stops for running background lanes, blocked nodes, completion, or the bounded step cap; inspect before " +
      "claiming progress.",
    );
  }

  if (
    distribution.direct.tools.includes("run_task_tree_direct") ||
    distribution.society.tools.includes("run_task_tree_elastic") ||
    taskTree.organismEntrypoints.includes("advance_task_tree") ||
    hasRun
  ) {
    lines.push(
      "Use the direct coordinator path for ready task-tree direct nodes. Use elastic society for ready society nodes " +
      "when work can be split into independent member contributions; use recursive delegated society only when nested role debate is a better fit.",
    );
  }

  return lines;
}
