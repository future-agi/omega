import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { safetyStatusReceipt } from "./receipts.js";
import type {
  CreateSafetyStatusToolOptions,
  SafetyStatusToolInput,
  SafetyStatusToolResult,
} from "./types.js";

export function createSafetyStatusTool(
  options: CreateSafetyStatusToolOptions,
): ToolDefinition<SafetyStatusToolInput, SafetyStatusToolResult> {
  return {
    name: "safety_status",
    description:
      "Passively inspect Omega chat approval and sandbox posture: permission mode, session-approved shell " +
      "prefixes, extra read roots, sandbox denylist, anti-leak paths, and safe operator commands. This tool is " +
      "read-only and never changes approvals, sandbox scope, files, network, or future tasks.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("safety_status", {
      title: "Safety status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local approval/sandbox posture inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/safety-status-tool" },
    }),
    execute(): SafetyStatusToolResult {
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      return safetyStatusReceipt({
        workspaceRoot: options.workspaceRoot,
        state: options.getOperatorState(),
        configuredReadRoots: options.getConfiguredReadRoots?.() ?? [],
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
      });
    },
  };
}
