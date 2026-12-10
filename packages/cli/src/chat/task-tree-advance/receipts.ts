import type { JsonObject, JsonValue } from "@omega/core";
import {
  OMEGA_CHAT_TASK_ADVANCE_PROTOCOL,
  type TaskTreeAdvanceRequest,
  type TaskTreeAdvanceRoute,
} from "./types.js";

export function taskTreeAdvanceRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_ADVANCE_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function taskTreeAdvanceResult(input: {
  readonly request: TaskTreeAdvanceRequest;
  readonly phase: "background" | "direct" | "elastic" | "society" | "idle";
  readonly route: TaskTreeAdvanceRoute;
  readonly result: JsonObject;
}): JsonObject {
  return {
    ok: input.result.ok === true,
    protocol: OMEGA_CHAT_TASK_ADVANCE_PROTOCOL,
    mode: "advance",
    phase: input.phase,
    route: input.route,
    task: input.request.continuation.dispatch.task,
    executes: input.result.executes === true,
    verified: false,
    result: input.result as JsonValue,
    nextActions: [
      ...(Array.isArray(input.result.nextActions) ? input.result.nextActions : []),
      ...nextActionsForPhase(input.phase),
    ],
  };
}

function nextActionsForPhase(phase: "background" | "direct" | "elastic" | "society" | "idle"): readonly string[] {
  switch (phase) {
    case "background":
      return [
        "Inspect newly started background lanes before using their results.",
        "Call advance_task_tree again after the started lanes finish.",
      ];
    case "direct":
      return [
        "Use the direct coordinator result as an artifact, not as proof of merge.",
        "Call advance_task_tree again for remaining ready nodes.",
      ];
    case "elastic":
      return [
        "Use the elastic fork-join result as an artifact, not as proof of merge.",
        "Call advance_task_tree again for remaining ready nodes.",
      ];
    case "society":
      return [
        "Use the delegated society result as an artifact, not as proof of merge.",
        "Call advance_task_tree again for remaining ready nodes.",
      ];
    case "idle":
      return [
        "No background or society step ran; inspect deferred reasons before retrying.",
      ];
  }
}
