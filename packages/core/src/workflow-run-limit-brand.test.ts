import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "./types.js";
import type { AgentWorkflow } from "./workflow.js";

type Core = typeof import("./index.js");
let installed: Core;
let bundled: Core;

beforeAll(async () => {
  vi.resetModules();
  installed = await import("./index.js");
  vi.resetModules();
  bundled = await import("./index.js");
  expect(installed.AgentWorkflowRunner).not.toBe(bundled.AgentWorkflowRunner);
  expect(installed.OmegaRuntime).not.toBe(bundled.OmegaRuntime);
  expect(installed.OmegaRunLimitExceededError).not.toBe(bundled.OmegaRunLimitExceededError);
}, 60_000);

describe.each(["single", "dual"] as const)("%s core run-limit brand", (copies) => {
  it.each(["renamed limit", "rewritten message", "full-shape object", "full-shape Error"] as const)(
    "uses constructor identity, not mutable fields, for a %s",
    async (kind) => {
      const core = copies === "single" ? installed : bundled;
      const genuine = kind === "renamed limit" || kind === "rewritten message";
      const attempts = genuine ? 1 : 3;
      let modelCalls = 0;
      const execute = vi.fn(async () => ({ ok: true }));
      const provider: ModelProvider = {
        id: "brand-loop-model", supports: ["text"],
        async generate() {
          modelCalls += 1;
          return { content: "", toolCalls: [{ id: `call-${modelCalls}`, name: "lookup", arguments: {} }] };
        }
      };
      const runtime = new installed.OmegaRuntime({
        providers: new installed.ProviderRegistry().register(provider),
        tools: new installed.ToolRegistry().register(installed.defineTool({
          name: "lookup", description: "Local fixture", inputSchema: { type: "object", properties: {} }, execute
        })),
        maxModelCalls: 1
      });
      const caught: InstanceType<Core["OmegaRunLimitExceededError"]>[] = [];
      const rethrown: unknown[] = [];
      const originalRun = runtime.run.bind(runtime);
      const run = vi.spyOn(runtime, "run").mockImplementation(async (...args) => {
        try {
          return await originalRun(...args);
        } catch (error) {
          if (!(error instanceof installed.OmegaRunLimitExceededError)) throw error;
          caught.push(error);
          let failure: unknown = error;
          if (kind === "renamed limit") error.name = "BudgetExceededError";
          else if (kind === "rewritten message") error.message = "Application budget exhausted";
          else {
            // Copy every public limit field without running its constructor: this must still retry.
            failure = Object.assign(kind === "full-shape Error" ? new Error(error.message) : {}, {
              name: error.name, message: error.message, code: error.code,
              limit: error.limit, attempted: error.attempted, turn: error.turn
            });
          }
          rethrown.push(failure);
          throw failure;
        }
      });
      const keeper = installed.agent({
        id: "keeper", name: "Keeper", instructions: "Use lookup", model: provider.id,
        tools: ["lookup"], sandbox: { mode: "none" }
      });
      const workflow: AgentWorkflow = {
        id: "brand-limit", name: "Run-limit identity",
        nodes: [{ id: "answer", kind: "agent", config: { agentId: keeper.spec.id, retry: { maxAttempts: 3, backoffMs: 0 } } }],
        edges: []
      };
      const events: string[] = [];
      const result = await new core.AgentWorkflowRunner({
        runtime, agents: [keeper.spec], onEvent: (event) => { events.push(event.kind); }
      }).run(workflow, { input: "Look up again" });

      expect(result.status).toBe("failed");
      expect(result.steps.find((step) => step.nodeId === "answer")).toMatchObject({ status: "failed", attempts });
      expect(run).toHaveBeenCalledTimes(attempts);
      expect(modelCalls).toBe(attempts);
      expect(execute).toHaveBeenCalledTimes(attempts);
      expect(events.filter((event) => event === "workflow.step.retrying")).toHaveLength(attempts - 1);
      expect(caught).toHaveLength(attempts);
      expect(rethrown).toHaveLength(attempts);
      for (const [index, error] of caught.entries()) {
        expect(error).toBeInstanceOf(installed.OmegaRunLimitExceededError);
        if (copies === "dual") expect(error).not.toBeInstanceOf(bundled.OmegaRunLimitExceededError);
        expect(error).toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 1, attempted: 2 });
        if (genuine) expect(rethrown[index]).toBe(error);
        else {
          expect(rethrown[index]).not.toBe(error);
          expect(rethrown[index]).not.toBeInstanceOf(installed.OmegaRunLimitExceededError);
          expect(rethrown[index]).toMatchObject({
            name: error.name, message: error.message, code: error.code,
            limit: error.limit, attempted: error.attempted, turn: error.turn
          });
        }
        await expect(run.mock.results[index]!.value).rejects.toBe(rethrown[index]);
      }
      if (kind === "renamed limit") expect(caught[0]!.name).toBe("BudgetExceededError");
      if (kind === "rewritten message") expect(caught[0]!.message).toBe("Application budget exhausted");
    }
  );
});
