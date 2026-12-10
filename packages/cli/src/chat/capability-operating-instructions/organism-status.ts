import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function organismStatusCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("organism_status")) {
    return [];
  }
  return [
    "Use `organism_status` before claiming the full Omega organism is integrated or ready; it is read-only " +
    "and aggregates task-tree orchestration, background/society/direct lane readiness, memory, tooling/MCP, " +
    "framework organs, realtime, safety, components, browser-driver readiness, connector catalog posture, and latest workflow evidence.",
    statusNextActionsClaimBlocker({
      toolName: "organism_status",
      claimScope: "full Omega organism readiness",
      examples: "status organs, task-tree core tools, lane coverage, organ coverage, route evidence, society evidence, or preflight readiness is incomplete",
    }),
    "`organism_status` proves integration posture only; ground actual completion in `workflow_status`, " +
    "`inspect_task_tree`, `task_tree_receipts`, laneMix, organCoverage, society/member-tool evidence, and receipts.",
  ];
}
