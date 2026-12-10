import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { parseTaskTreeStatusInput } from "./input.js";
import {
  taskTreeStatusResult,
  taskTreeStatusRuntimeUnavailableReceipt,
} from "./receipts.js";
import { inspectTaskTreeStatus } from "./status.js";
import type {
  CreateTaskTreeStatusToolOptions,
  TaskTreeStatusToolInput,
} from "./types.js";

export function createTaskTreeStatusTool(
  options: CreateTaskTreeStatusToolOptions,
): ToolDefinition<TaskTreeStatusToolInput, JsonValue> {
  return {
    name: "inspect_task_tree",
    description:
      "Read the whole status of a prior dispatch_task_tree receipt without starting work. Resolves a dispatch " +
      "receipt directly, by receiptId, or from latest:true/default latest, then reports done/running/ready/" +
      "waiting/blocked nodes, laneMix for background/society/direct coverage, organCoverage for external " +
      "research/runtime organs/capability map/connector apps when present, preflightAudit from organism_entry planning " +
      "when available, executionCapabilities for visible background/direct/elastic/society routes when attached, " +
      "readySocietyParallelTeamRoutes when a society node over workstream nodes (Omega's own workstream plan's society integration, or a planner's society node that is not an integrator or recommendation) should use fixed-society parallel teams, " +
      "and next safe advance actions.",
    inputSchema: {
      type: "object",
      properties: {
        dispatch: { type: "object", description: "The prior dispatch_task_tree tree receipt. Optional when receiptId/latest/default latest is used." },
        receiptId: { type: "string", description: "Optional durable task-tree receipt id to inspect." },
        latest: { type: "boolean", description: "When true and dispatch is omitted, inspect the latest durable task-tree receipt in this session." },
        waitMs: { type: "number", description: "Optional bounded wait for running lanes before inspecting, capped at 2000ms." },
      },
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("inspect_task_tree", {
      title: "Inspect task tree",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Read-only task-tree status inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/task-tree-status-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const parsed = parseTaskTreeStatusInput(rawInput, options.resolveDispatch);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return taskTreeStatusRuntimeUnavailableReceipt() as JsonValue;
      }
      if (parsed.request.waitMs > 0) {
        await options.waitForRunningTasks?.(parsed.request.waitMs);
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return taskTreeStatusRuntimeUnavailableReceipt() as JsonValue;
      }
      const status = inspectTaskTreeStatus({
        dispatch: parsed.request.dispatch,
        tasks: freshTasks,
      });
      return taskTreeStatusResult({
        request: parsed.request,
        status,
        ...(options.getTools !== undefined ? { tools: options.getTools() } : {}),
      }) as JsonValue;
    },
  };
}
