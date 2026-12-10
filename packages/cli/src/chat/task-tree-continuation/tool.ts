import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { continueTaskTreeDispatch } from "./continue.js";
import { parseTaskTreeContinuationInput } from "./input.js";
import { backgroundTaskRuntimeUnavailableReceipt } from "./receipts.js";
import type {
  CreateTaskTreeContinuationToolOptions,
  TaskTreeContinuationToolInput,
} from "./types.js";

export function createTaskTreeContinuationTool(
  options: CreateTaskTreeContinuationToolOptions,
): ToolDefinition<TaskTreeContinuationToolInput, JsonValue> {
  return {
    name: "continue_task_tree",
    description:
      "Continue a previous dispatch_task_tree result by inspecting live background lanes, then starting newly " +
      "unblocked researcher/coder dependency nodes. Resolves a dispatch receipt directly, by receiptId, or from " +
      "latest:true/default latest. Does not re-plan, duplicate existing lanes, merge work, or claim verification.",
    inputSchema: {
      type: "object",
      properties: {
        dispatch: {
          type: "object",
          description: "The prior dispatch_task_tree tree receipt containing task, nodes, and protocol fields. Optional when receiptId/latest/default latest is used.",
        },
        receiptId: {
          type: "string",
          description: "Optional durable task-tree receipt id to continue.",
        },
        latest: {
          type: "boolean",
          description: "When true and dispatch is omitted, continue the latest durable task-tree receipt in this session.",
        },
        waitMs: {
          type: "number",
          description: "Optional bounded wait for running lanes before continuing, capped at 2000ms.",
        },
        maxLaunches: {
          type: "number",
          description: "Maximum newly unblocked background lanes to start now. Defaults to 3, capped at 4.",
        },
        allowedAgents: {
          type: "array",
          items: { type: "string", enum: ["researcher", "coder"] },
          description: "Optional background lane allowlist. Defaults to researcher and coder.",
        },
      },
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("continue_task_tree", {
      title: "Continue task tree",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "May start additional autonomous background sub-agent lanes.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-continuation-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const parsed = parseTaskTreeContinuationInput(rawInput, options.defaultMaxLaunches, options.resolveDispatch);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return backgroundTaskRuntimeUnavailableReceipt() as JsonValue;
      }
      if (parsed.request.waitMs > 0) {
        await options.waitForRunningTasks?.(parsed.request.waitMs);
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return backgroundTaskRuntimeUnavailableReceipt() as JsonValue;
      }
      return await continueTaskTreeDispatch({
        request: parsed.request,
        tasks: freshTasks,
        start: options.start,
      }) as JsonValue;
    },
  };
}
