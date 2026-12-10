import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function societyCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("society_status")) {
    return [];
  }
  return [
    "Use `society_status` before claiming society, elastic fork-join, background task distribution, or the " +
    "three-lane organism breakdown is wired; it is read-only and reports route posture, subagent roster, " +
    "task-tree distribution tools, background lanes, shared society-brain linkage, and latest workflow evidence.",
    statusNextActionsClaimBlocker({
      toolName: "society_status",
      claimScope: "society/task-distribution work",
      examples: "the society lane is missing, executionCapabilities lack an elastic/delegated society route, planned society nodes are not execution proof, or the task tree is incomplete",
    }),
    "Use `society_status` for integration posture, then use `run_task_tree`, `drive_task_tree`, or `advance_task_tree` " +
    "for actual work; do not manually simulate fixed/elastic society, background lanes, or task-tree receipts in prose.",
  ];
}
