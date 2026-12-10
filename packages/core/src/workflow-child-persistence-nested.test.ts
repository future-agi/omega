// MA14 r3 (lens #4870 P2): a child persistence error raised inside a NESTED child keeps its failure code, so the
// enclosing workflow or map step does not retry the child (and repeat its side effects). Deterministic models only.
import { describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";

const MODEL = "ma14-r3-deterministic";

function fixture() {
  const model = functionModel({ id: MODEL, respond: () => "child answer" });
  const worker = agent({ id: "worker", name: "Worker", model: MODEL, memory: false, instructions: "Answer." });
  const leaf = defineWorkflow({ id: "leaf", name: "Leaf", steps: [inputStep("in"), agentStep("reply", worker), outputStep("out")] });
  // C does real work (one model call), then reaches a per-thread step: with no sessionId that step fails with
  // per_thread_needs_session, which is never retried.
  const child = defineWorkflow({
    id: "child", name: "Child",
    steps: [inputStep("in"), agentStep("work", worker), subworkflowStep("inner", leaf, { persistence: "per-thread" }), outputStep("out")]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return { app, model, child };
}

describe("MA14 r3: nested child persistence errors are not retried by the enclosing step", () => {
  it("a workflow step with retry maxAttempts 3 runs its child once and records the failure code", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "outer", name: "Outer", steps: [inputStep("input"), subworkflowStep("sub", child, { retry: { maxAttempts: 3 } }), outputStep("final")]
    });
    const run = await app.runWorkflow(parent, "go");
    expect(run.status).toBe("failed");
    expect(model.requests).toHaveLength(1);
    expect(run.steps.find((step) => step.nodeId === "sub")).toMatchObject({ status: "failed", attempts: 1, metadata: { failure: "per_thread_needs_session" } });
  });

  it("a map step with retry maxAttempts 3 runs its item's child once and records the failure code", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "outer-map", name: "Outer map", steps: [inputStep("input"), mapStep("each", child, { retry: { maxAttempts: 3 } }), outputStep("final")]
    });
    const run = await app.runWorkflow(parent, ["one"]);
    expect(run.status).toBe("failed");
    expect(model.requests).toHaveLength(1);
    expect(run.steps.find((step) => step.nodeId === "each")).toMatchObject({ status: "failed", attempts: 1, metadata: { failure: "per_thread_needs_session" } });
  });

  it("the failing per-thread step itself records the failure code", async () => {
    const { app, child } = fixture();
    const run = await app.runWorkflow(child, "go");
    expect(run.status).toBe("failed");
    // The step has no retry policy, so its record carries no attempts count; it ran once and keeps the code.
    const inner = run.steps.filter((step) => step.nodeId === "inner");
    expect(inner).toHaveLength(1);
    expect(inner[0]).toMatchObject({ status: "failed", metadata: { failure: "per_thread_needs_session" } });
  });
});
