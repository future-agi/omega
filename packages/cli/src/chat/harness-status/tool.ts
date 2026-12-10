import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { harnessStatusReceipt } from "./receipts.js";
import type {
  CreateHarnessStatusToolOptions,
  HarnessStatusToolInput,
  HarnessStatusToolResult,
} from "./types.js";

export function createHarnessStatusTool(
  options: CreateHarnessStatusToolOptions,
): ToolDefinition<HarnessStatusToolInput, HarnessStatusToolResult> {
  return {
    name: "harness_status",
    description:
      "Report what THIS chat session is doing right now and what it has already done — the live " +
      "per-run tool-call ledger (`thisRun`: the in-flight turn, which tools were called, which " +
      "failed and why, what is still outstanding) — plus Omega Harness OS proof spine posture: " +
      "reality kernel, quorum/refutation, verified memory/release promotion, governed tool " +
      "admission, promotion ledger, and whether this chat session is attached to a live Harness OS " +
      "runtime. Call this when asked about status, progress, what you just did, why something " +
      "failed, or whether a step is still running. This tool is read-only and does not boot the " +
      "harness, run verification, promote memory/releases, admit tools, read files, or mutate ledgers.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("harness_status", {
      title: "Harness status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local Harness OS proof-spine posture inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/harness-status-tool" },
    }),
    execute(): HarnessStatusToolResult {
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      const runActivity = options.getRunActivity?.();
      return harnessStatusReceipt({
        workspaceRoot: options.workspaceRoot,
        projectId: options.getProjectId(),
        sessionId: options.getSessionId(),
        tools: options.getTools(),
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
        ...(runActivity !== undefined ? { runActivity } : {}),
        flags: options.getFlags?.() ?? {},
      });
    },
  };
}
