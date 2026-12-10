import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function workflowCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("workflow_status")) {
    return [];
  }
  return [
    "For progress, status, failure, pause, wait, or \"are we starting a new thing\" questions about current work, use `workflow_status` first and answer from current receipts instead of starting or re-planning a task tree.",
    "Use `workflow_status` before claiming a route has settled, the three-lane organism breakdown is complete, " +
    "organ coverage is full-stack, or merge/continuation work is resolved; it is read-only and reports the current " +
    "route, latest workflow receipt summary, laneMix, organCoverage, merge-pending ids, continuation evidence, " +
    "browser-driver readiness, connector catalog posture, and safe next controls.",
    statusNextActionsClaimBlocker({
      toolName: "workflow_status",
      claimScope: "workflow/progress/completion work",
      examples: "no settled receipt exists, merge review is pending, continuation is required, lane/organ/route evidence is partial, or organism preflight is dirty",
    }),
    "Use `workflow_status` for the current session route receipt, then `inspect_task_tree` or `task_tree_receipts` " +
    "for deeper durable task-tree detail; if it reports merge pending, call `request_background_merge` before finalizing.",
  ];
}
