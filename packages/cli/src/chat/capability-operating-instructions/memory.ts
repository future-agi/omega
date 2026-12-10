import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function memoryCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("memory_status")) {
    return [];
  }
  return [
    "Use `memory_status` before claiming chat memory/learning is wired or before deciding memory is empty; it is " +
    "read-only and reports scoped record counts, learned-convention count, search/ops/rollback support, recent " +
    "record ids without content, and shared society-brain linkage.",
    statusNextActionsClaimBlocker({
      toolName: "memory_status",
      claimScope: "memory/learning work",
      examples: "memory evidence is missing, recall is required before remembered-context claims, learned conventions are absent, or shared society brain linkage is missing",
    }),
    "Use `recall` for specific remembered content, `remember` only for durable user/project facts the user wants " +
    "kept, and `forget` only for explicit erasure requests; do not infer memory state from prose when " +
    "`memory_status` is available.",
  ];
}
