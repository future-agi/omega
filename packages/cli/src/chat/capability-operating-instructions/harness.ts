import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function harnessCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("harness_status")) {
    return [];
  }
  return [
    "Use `harness_status` before claiming Harness OS reality-kernel, quorum/refutation, verified memory/release " +
    "promotion, governed tool admission, promotion-ledger, or durable runtime actuation is available; it is " +
    "read-only and reports proof-spine posture without booting the harness or running verification.",
    statusNextActionsClaimBlocker({
      toolName: "harness_status",
      claimScope: "Harness OS proof-spine work",
      examples: "live runtime attachment, durable ledger persistence, fresh GroundTruthReceipt evidence, or verified promotion proof is unavailable",
    }),
    "`harness_status` proves kernel/tool visibility and safety boundaries, not that a promotion happened; ground " +
    "memory, release, or tool-admission claims in fresh reality receipts plus promotion-kernel decisions.",
  ];
}
