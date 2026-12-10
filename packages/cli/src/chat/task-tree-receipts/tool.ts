import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeReceiptsInput } from "./input.js";
import {
  taskTreeReceiptDetailReceipt,
  taskTreeReceiptLatestReceipt,
  taskTreeReceiptListReceipt,
} from "./receipts.js";
import type {
  CreateTaskTreeReceiptsToolOptions,
  TaskTreeReceiptsToolInput,
} from "./types.js";

export function createTaskTreeReceiptsTool(
  options: CreateTaskTreeReceiptsToolOptions,
): ToolDefinition<TaskTreeReceiptsToolInput, JsonValue> {
  return {
    name: "task_tree_receipts",
    description:
      "Read durable dispatch_task_tree receipts stored for this chat session. Use it in later turns " +
      "to recover the full receipt needed by advance_task_tree without re-planning; summaries include laneMix, " +
      "organCoverage, preflightAudit, and executionCapabilities route readiness when available.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional receipt id to retrieve." },
        latest: { type: "boolean", description: "When true, retrieve the latest full dispatch receipt." },
      },
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("task_tree_receipts", {
      title: "Task-tree receipts",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Read-only inspection of local chat-session task-tree receipt metadata." },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-receipts-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const request = parseTaskTreeReceiptsInput(rawInput);
      const receipts = options.getReceipts() ?? [];
      if (request.id !== undefined) {
        return taskTreeReceiptDetailReceipt({ id: request.id, receipts }) as JsonValue;
      }
      if (request.latest) {
        return taskTreeReceiptLatestReceipt({ receipts }) as JsonValue;
      }
      return taskTreeReceiptListReceipt({ receipts }) as JsonValue;
    },
  };
}
