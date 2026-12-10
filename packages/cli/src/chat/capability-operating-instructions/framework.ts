import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function frameworkCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("framework_status")) {
    return [];
  }
  return [
    "Use `framework_status` before claiming framework/runtime organs are active, including metacognition, " +
    "foraging, context rot, runtime tool forge, RSI, causal attribution `/why`, or deterministic eval; it is " +
    "read-only and reports posture plus safe operator/model-callable commands without running those organs.",
    statusNextActionsClaimBlocker({
      toolName: "framework_status",
      claimScope: "framework/runtime-organ work",
      examples: "flagship organs, forge, causal attribution, RSI, eval, or runtime-organ evidence is unavailable or only posture-level",
    }),
    "`framework_status` proves availability and safety boundaries, not that a runtime organ produced evidence; " +
    "ground actual metacognition, foraging, tool forge, RSI, `/why`, or eval claims in the relevant receipts.",
  ];
}
