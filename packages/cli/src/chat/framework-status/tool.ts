import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { frameworkStatusReceipt } from "./receipts.js";
import { frameworkStatusModelProjection } from "../status-tool-model-projection.js";
import type {
  CreateFrameworkStatusToolOptions,
  FrameworkStatusToolInput,
  FrameworkStatusToolResult,
} from "./types.js";

export function createFrameworkStatusTool(
  options: CreateFrameworkStatusToolOptions,
): ToolDefinition<FrameworkStatusToolInput, FrameworkStatusToolResult> {
  return {
    name: "framework_status",
    description:
      "Passively inspect Omega framework/runtime-organ posture: flagship organs, metacognition, foraging, " +
      "context rot, RSI, runtime tool forge, causal attribution, deterministic eval, and safe inspection commands. " +
      "This tool is read-only and does not run evals, forge tools, start model turns, mutate the agent, or read files.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("framework_status", {
      title: "Framework status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      repeatPolicy: "reuse-until-mutation",
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local framework/runtime-organ posture inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/framework-status-tool" },
    }),
    projectResultForModel: frameworkStatusModelProjection,
    execute(): FrameworkStatusToolResult {
      const lastRunId = options.getLastRunId?.();
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      return frameworkStatusReceipt({
        workspaceRoot: options.workspaceRoot,
        projectId: options.getProjectId(),
        sessionId: options.getSessionId(),
        model: options.getModel(),
        providerId: options.getProviderId(),
        tools: options.getTools(),
        ...(lastRunId !== undefined ? { lastRunId } : {}),
        lastTraceEvents: options.getLastTraceEvents?.() ?? 0,
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
        flags: options.getFlags?.() ?? {},
      });
    },
  };
}
