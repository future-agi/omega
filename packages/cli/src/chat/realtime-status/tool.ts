import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { buildChatRealtimeStatus } from "../realtime-status.js";
import {
  isRealtimeStatusToolInput,
  realtimeStatusToolCommandArgs,
} from "./input.js";
import { realtimeStatusToolReceipt } from "./receipts.js";
import type {
  CreateRealtimeStatusToolOptions,
  RealtimeStatusToolInput,
  RealtimeStatusToolResult,
} from "./types.js";

export function createRealtimeStatusTool(
  options: CreateRealtimeStatusToolOptions,
): ToolDefinition<RealtimeStatusToolInput, RealtimeStatusToolResult> {
  return {
    name: "realtime_status",
    description:
      "Passively inspect Omega chat realtime/session-continuity posture: attached remote realtime session, " +
      "personal-process discovery state, notification receipt readiness, and safe operator commands. " +
      "This tool is read-only and does not perform live network probes; use the returned commands for explicit live inspection.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Optional remote realtime session id to prepare inspection commands for." },
        serverUrl: { type: "string", description: "Optional realtime server URL to include in passive command guidance. No network request is made." },
      },
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("realtime_status", {
      title: "Realtime status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local realtime/session-continuity inspection; no live network probe." },
      provenance: { kind: "local", source: "@omega/cli/chat/realtime-status-tool" },
    }),
    async execute(rawInput): Promise<RealtimeStatusToolResult> {
      const input = isRealtimeStatusToolInput(rawInput) ? rawInput : {};
      const commandArgs = realtimeStatusToolCommandArgs(input);
      const attachment = options.getAttachment();
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      const status = await buildChatRealtimeStatus({
        json: true,
        commandArgs,
        workspaceRoot: options.workspaceRoot,
        projectId: options.getProjectId(),
        chatSessionId: options.getSessionId(),
        agentId: options.getAgentId(),
        model: options.getModel(),
        providerId: options.getProviderId(),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(attachment !== undefined ? { attachment } : {}),
      });
      return realtimeStatusToolReceipt(status, lastWorkflowReceipt);
    },
  };
}
