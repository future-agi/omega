import { describe, expect, it, vi } from "vitest";
import {
  agent, agentStep, AgentWorkflowRunner, defineWorkflow, mapStep, OmegaRuntime,
  ProviderRegistry, subworkflowStep, type AgentWorkflowStreamEvent
} from "./index.js";
import { scriptedModel } from "./testing.js";

// A real core guardrail refuses before any model call. The handler, not that
// guardrail, is the terminal failure if its callback throws or returns a bad route.
describe.each([
  { failure: "error_handler_failed", handler: () => { throw new Error("handler broke"); } },
  { failure: "error_handler_invalid", handler: () => ({ goto: "undeclared" }) }
])("$failure after a guardrail refusal", ({ failure, handler }) => {
  it.each(["direct", "workflow", "map"] as const)("keeps count-only evidence on the original step (%s)", async (kind) => {
    const model = scriptedModel({ id: "guarded", turns: ["unreachable"] });
    const helper = agent({ name: "Guarded helper", model: model.id, instructions: "Help", guardrails: [
      { id: "blocked", description: "Always block", stages: ["input"], severity: "block", check: () => ({ action: "block", reason: "fixture" }) }
    ] });
    const onError = vi.fn(handler);
    const child = defineWorkflow({ name: "Child", steps: [agentStep("answer", helper, { inline: true, onError })] });
    const workflow = kind === "direct" ? child : defineWorkflow({ name: "Parent", steps: [
      kind === "map" ? mapStep("items", child) : subworkflowStep("child", child)
    ] });
    const events: AgentWorkflowStreamEvent[] = [];
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
      subgraphs: true, onEvent: (event) => { events.push(event); } });
    const run = await runner.run(workflow.workflow, { input: kind === "map" ? ["item"] : "item" });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(model.calls).toBe(0);
    expect(run.status).toBe("failed");
    const terminal = run.steps.find((step) => step.status === "failed");
    expect(terminal?.nodeId).toBe(kind === "direct" ? "answer" : kind === "map" ? "items" : "child");
    expect(terminal?.metadata?.refusal).toBeUndefined();
    expect(run.refusal).toBeUndefined();
    expect(run.metadata?.refusal).toBeUndefined();
    const failed = events.find((event) => event.kind === "workflow.step.failed" && event.nodeId === "answer");
    for (const metadata of [failed?.metadata, failed?.step?.metadata]) {
      expect(metadata).toMatchObject({ failure, refusalObserved: true });
      expect(metadata?.refusal).toBeUndefined();
    }
  });
});
