import { describe, expect, it } from "vitest";
import type { RuntimeToolResultContext, RuntimeToolResultDirective } from "./runtime.js";
import type { ToolResult } from "./types.js";
import { composeWorkflowAgentRunOptions, type WorkflowAgentRunOptions } from "./workflow-step-hooks.js";

const runnerDirective: RuntimeToolResultDirective = { action: "finalize", reason: "runner directive" };
const hookDirective: RuntimeToolResultDirective = { action: "continue", reason: "hook directive" };
const result: ToolResult = { id: "note-1", name: "note", ok: true, content: "Fixture note." };
const context = { turn: 1, call: { id: result.id, name: result.name, arguments: {} } } as RuntimeToolResultContext;

describe("composed workflow onToolResult handlers", () => {
  it.each([
    { owner: "runner", runnerValue: runnerDirective, expected: runnerDirective },
    { owner: "hook when the runner returns undefined", runnerValue: undefined, expected: hookDirective }
  ])("returns the directive from the $owner and awaits both handlers in order", async ({ runnerValue, expected }) => {
    const order: string[] = [];
    const composed = composeWorkflowAgentRunOptions<WorkflowAgentRunOptions>({
      onToolResult: async (seen, ctx) => {
        expect(seen).toBe(result);
        expect(ctx).toBe(context);
        order.push("runner started");
        await Promise.resolve();
        order.push("runner finished");
        return runnerValue;
      }
    }, {
      onToolResult: async (seen, ctx) => {
        expect(seen).toBe(result);
        expect(ctx).toBe(context);
        order.push("hook started");
        await Promise.resolve();
        order.push("hook finished");
        return hookDirective;
      }
    });
    const value = await composed.onToolResult!(result, context);
    expect(order).toEqual(["runner started", "runner finished", "hook started", "hook finished"]);
    expect(value).toBe(expected);
  });
});
