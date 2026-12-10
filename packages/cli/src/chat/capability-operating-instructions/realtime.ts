import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function realtimeCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("realtime_status")) {
    return [];
  }
  return [
    "Use `realtime_status` before claiming realtime/session continuity, notification follow-up, live-session " +
    "supervision, or restored attachment state; it is read-only and reports attached remote session posture, " +
    "personal-process visibility, notification receipt readiness, and safe operator commands without live probes.",
    statusNextActionsClaimBlocker({
      toolName: "realtime_status",
      claimScope: "realtime/session-continuity work",
      examples: "no realtime session is attached, the requested session is not attached, personal process state is not visible, or notification receipt follow-up is not requested or ready",
    }),
    "Use returned `/realtime` commands only for explicit inspection or attachment; do not infer live network, " +
    "background supervision, or autonomous notification continuity from prose when `realtime_status` is available.",
  ];
}
