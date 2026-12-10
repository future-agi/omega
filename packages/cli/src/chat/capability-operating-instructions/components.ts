import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function componentCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("component_status")) {
    return [];
  }
  return [
    "Use `component_status` before claiming the Omega chat OS has all major local components wired; it is " +
    "read-only and reports component/release coverage, visible local routes, backend boundaries, focused proof " +
    "summaries, and the current model-callable tool inventory.",
    statusNextActionsClaimBlocker({
      toolName: "component_status",
      claimScope: "component/release integration work",
      examples: "release readiness, local wiring, route coverage, component groups, or focused receipt proof is missing",
    }),
    "For full-stack chat-OS work, combine `component_status` with task-tree receipts, `laneMix`, `organCoverage`, " +
    "member-tool evidence, and safety/realtime status instead of relying on prose promises about integration.",
  ];
}
