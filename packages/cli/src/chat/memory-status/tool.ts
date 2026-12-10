import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { memoryStatusReceipt } from "./receipts.js";
import { memoryStatusModelProjection } from "../status-tool-model-projection.js";
import type {
  CreateMemoryStatusToolOptions,
  MemoryStatusToolInput,
  MemoryStatusToolResult,
} from "./types.js";

export function createMemoryStatusTool(
  options: CreateMemoryStatusToolOptions,
): ToolDefinition<MemoryStatusToolInput, MemoryStatusToolResult> {
  return {
    name: "memory_status",
    description:
      "Passively inspect Omega chat memory storage status: scoped record counts, stored convention count, " +
      "memory connector support, recent record ids/metadata without content, shared society-brain linkage, and safe " +
      "operator/model commands. This tool is read-only and does not search, write, delete, or run a model turn.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("memory_status", {
      title: "Memory status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      repeatPolicy: "reuse-until-mutation",
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local memory/society-brain posture inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/memory-status-tool" },
    }),
    projectResultForModel: memoryStatusModelProjection,
    async execute(): Promise<MemoryStatusToolResult> {
      const brain = options.getBrain?.();
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      return memoryStatusReceipt({
        memory: options.memory,
        projectId: options.getProjectId(),
        sessionId: options.getSessionId(),
        agentId: options.getAgentId(),
        ...(options.userId !== undefined ? { userId: options.userId } : {}),
        ...(brain !== undefined ? { brain } : {}),
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
      });
    },
  };
}
