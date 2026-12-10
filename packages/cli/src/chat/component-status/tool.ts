import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { componentStatusReceipt } from "./receipts.js";
import type {
  ComponentStatusToolInput,
  CreateComponentStatusToolOptions,
} from "./types.js";

export function createComponentStatusTool(
  options: CreateComponentStatusToolOptions,
): ToolDefinition<ComponentStatusToolInput, JsonValue> {
  return {
    name: "component_status",
    description:
      "Passively inspect the Omega chat component/release inventory: local component wiring, visible " +
      "routes, backend boundaries, focused proof summaries, and currently model-callable tools. Use this before " +
      "claiming the chat OS has all components wired. This tool is read-only and does not run commands.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("component_status", {
      title: "Component status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local component/release inventory inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/component-status-tool" },
    }),
    execute(): JsonValue {
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      return componentStatusReceipt({
        tools: options.getTools(),
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
      });
    },
  };
}
