// beforeNode / afterNode step hooks: skip any step kind with a supplied output, or replace a step's output.
// Every model is functionModel (deterministic); nothing reaches the network.
import { describe, expect, it } from "vitest";
import {
  agent, agentStep, approvalStep, createOmega, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep, tool, toolStep, waitStep
} from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonValue } from "./types.js";
import { APPROVED, loopModels, revisionLoop } from "./workflow-loops.fixture.js";
import { WorkflowStepHookError, type WorkflowStepHooks } from "./workflow-step-hooks.js";

const CHILD_MODEL = "node-hooks-child-deterministic";

function fixture() {
  const model = functionModel({ id: CHILD_MODEL, respond: () => "child answer" });
  const worker = agent({ id: "worker", name: "Worker", model: CHILD_MODEL, memory: false, instructions: "Answer." });
  const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep("in"), agentStep("work", worker), outputStep("out")] });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return { app, model, child };
}

/** Skips `nodeId` with `{ cached: true }` and records every beforeNode / afterNode call. */
function skipping(nodeId: string, extra: Partial<WorkflowStepHooks> = {}) {
  const calls: string[] = [];
  const hooks: WorkflowStepHooks = {
    beforeNode: (ctx) => {
      calls.push(`before:${ctx.node.id}`);
      return ctx.node.id === nodeId ? { output: { cached: true } } : undefined;
    },
    afterNode: (ctx) => { calls.push(`after:${ctx.node.id}`); },
    ...extra
  };
  return { hooks, calls };
}

describe("beforeNode / afterNode step hooks (MA16)", () => {
  it("beforeNode skips a workflow step: the child's agents never run and the next step gets the supplied output", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "parent", name: "Parent",
      steps: [inputStep("input"), subworkflowStep("inner", child), outputStep("final")]
    });
    const { hooks, calls } = skipping("inner");
    const run = await app.runWorkflow(parent, "go", { stepHooks: hooks });
    expect(run.status).toBe("succeeded");
    expect(model.requests).toHaveLength(0);
    expect(run.output).toEqual({ cached: true });
    const inner = run.steps.filter((step) => step.nodeId === "inner");
    expect(inner).toHaveLength(1);
    expect(inner[0]).toMatchObject({ status: "succeeded", output: { cached: true } });
    expect(inner[0]!.childRuns).toBeUndefined();
    expect(calls).not.toContain("before:work");
    // A skipped step's afterNode is not called; the other steps' are.
    expect(calls).toEqual(["before:input", "after:input", "before:inner", "before:final", "after:final"]);
  });

  it("beforeNode skips a map step: no item runs and the supplied output flows on", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "fanout", name: "Fan-out",
      steps: [inputStep("input"), mapStep("each", child), outputStep("final")]
    });
    const { hooks } = skipping("each");
    const run = await app.runWorkflow(parent, ["a", "b", "c"] as unknown as JsonValue, { stepHooks: hooks });
    expect(run.status).toBe("succeeded");
    expect(model.requests).toHaveLength(0);
    expect(run.output).toEqual({ cached: true });
  });

  it("beforeNode skips a tool step (a remote member's call): the tool never runs", async () => {
    const calls: string[] = [];
    const remote = tool({ name: "ask_remote", description: "Ask a remote member.", inputSchema: { q: "string" },
      execute: async ({ q }: { q: string }) => { calls.push(q); return { answer: "remote" }; } });
    const flow = defineWorkflow({ id: "remote", name: "Remote", steps: [inputStep("input"), toolStep("ask", remote, { arguments: { q: "hi" } }), outputStep("final")] });
    const app = createOmega({ trace: new InMemoryTraceSink() });
    const run = await app.runWorkflow(flow, "go", { stepHooks: skipping("ask").hooks });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual([]);
    expect(run.output).toEqual({ cached: true });
    expect(run.steps.find((step) => step.nodeId === "ask")).toMatchObject({ metadata: { suppliedBy: "beforeNode" } });
  });

  it("afterNode replaces a loop step's output: the loop's until holds after one pass", async () => {
    const { writer, reviewer } = loopModels({ approveAt: null });
    const app = createOmega({ providers: [writer, reviewer] });
    const hooks: WorkflowStepHooks = {
      afterNode: (ctx, outcome) => ctx.node.id === "review" ? { output: { ...(outcome.output as object), content: APPROVED } } : undefined
    };
    const run = await app.runWorkflow(revisionLoop(3), "brief", { stepHooks: hooks });
    expect(run.status).toBe("succeeded");
    expect(writer.requests).toHaveLength(1);
    expect(reviewer.requests).toHaveLength(1);
    expect(run.steps.filter((step) => step.nodeId === "review").map((step) => (step.output as { content?: string }).content)).toEqual([APPROVED]);
    expect(run.output).toMatchObject({ verdict: APPROVED });
  });

  it("a skipped step is checkpointed and journaled once; resume does not call beforeNode for it again", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "parent-wait", name: "Parent with wait",
      steps: [inputStep("input"), subworkflowStep("inner", child), waitStep("hold", { resumeKey: "hold" }), outputStep("final", { inputFrom: "nodes.inner" })]
    });
    const first = skipping("inner");
    const waiting = await app.runWorkflow(parent, "go", { stepHooks: first.hooks });
    expect(waiting.status).toBe("waiting");
    const checkpoint = waiting.checkpoints.at(-1)!;
    expect(checkpoint.state.nodes).toMatchObject({ inner: { cached: true } });

    const second = skipping("inner");
    const resumed = await app.resumeWorkflow(parent, "go", { checkpoint, stepHooks: second.hooks, metadata: { workflowResumes: { hold: "ok" } } });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ cached: true });
    expect(second.calls).not.toContain("before:inner");
    expect(resumed.steps.filter((step) => step.nodeId === "inner")).toHaveLength(1);
    expect(model.requests).toHaveLength(0);
  });

  // Merge with the train's child continuation: a workflow step whose child paused is CONTINUED on resume (its child runs
  // from the child checkpoint). That is the same step, already decided: beforeNode is not asked again (it could otherwise
  // replace a partly-run child), while afterNode still sees the step complete.
  it("does not ask beforeNode again when a paused child workflow step is continued on resume", async () => {
    const { app } = fixture();
    const asking = defineWorkflow({ id: "child-ask", name: "Child ask",
      steps: [inputStep("in"), waitStep("ask", { resumeKey: "ask" }), outputStep("out", { inputFrom: "nodes.ask.value" })] });
    const parent = defineWorkflow({ id: "parent-continue", name: "Parent continue",
      steps: [inputStep("input"), subworkflowStep("inner", asking), outputStep("final")] });
    const first = skipping("none");
    const waiting = await app.runWorkflow(parent, "go", { stepHooks: first.hooks });
    expect(waiting.status).toBe("waiting");
    expect(first.calls.filter((call) => call === "before:inner")).toHaveLength(1);
    const second = skipping("none");
    const resumed = await app.resumeWorkflow(parent, "go", { checkpoint: waiting.checkpoints.at(-1)!, stepHooks: second.hooks,
      metadata: { workflowResumes: { "inner/ask": "answered" } } });
    expect(resumed.status).toBe("succeeded");
    expect(second.calls).not.toContain("before:inner");
    expect(second.calls).toContain("after:inner");
  });

  it("a beforeNode throw fails the step once with a typed error: no retry, the step's agent never runs", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "gated", name: "Gated",
      steps: [inputStep("input"), subworkflowStep("inner", child, { retry: { maxAttempts: 3 } }), outputStep("final")]
    });
    let calls = 0;
    const run = await app.runWorkflow(parent, "go", {
      stepHooks: { beforeNode: (ctx) => { if (ctx.node.id === "inner") { calls += 1; throw new Error("policy says no"); } } }
    });
    expect(run.status).toBe("failed");
    expect(calls).toBe(1);
    expect(model.requests).toHaveLength(0);
    const step = run.steps.find((item) => item.nodeId === "inner")!;
    expect(step).toMatchObject({ status: "failed", metadata: { failure: "step_hook_failed", hook: "beforeNode" } });
    expect(step.error).toContain("policy says no");
  });

  it("an afterNode throw fails the step once: the step's side effect is not repeated by a retry", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "checked", name: "Checked",
      steps: [inputStep("input"), subworkflowStep("inner", child, { retry: { maxAttempts: 3 } }), outputStep("final")]
    });
    const run = await app.runWorkflow(parent, "go", {
      stepHooks: { afterNode: (ctx) => { if (ctx.node.id === "inner") throw new Error("output rejected"); } }
    });
    expect(run.status).toBe("failed");
    expect(model.requests).toHaveLength(1);
    const step = run.steps.find((item) => item.nodeId === "inner")!;
    expect(step).toMatchObject({ status: "failed", metadata: { failure: "step_hook_failed", hook: "afterNode" } });
    expect(new WorkflowStepHookError("afterNode", "inner", new Error("x"))).toMatchObject({ name: "WorkflowStepHookError", hook: "afterNode", nodeId: "inner" });
  });
  // Sol #4208 F1: a step resuming from its own wait was decided when it first ran.
  it("a step resumed from its own wait is not asked again: the resume value is kept", async () => {
    const { app } = fixture();
    const flow = defineWorkflow({ id: "held", name: "Held", steps: [inputStep("input"), waitStep("hold", { resumeKey: "hold" }), outputStep("final")] });
    const first = skipping("none");
    const waiting = await app.runWorkflow(flow, "go", { stepHooks: first.hooks });
    expect(waiting.status).toBe("waiting");
    expect(first.calls).toContain("before:hold");
    const second = skipping("hold");
    const resumed = await app.resumeWorkflow(flow, "go", {
      checkpoint: waiting.checkpoints.at(-1)!, stepHooks: second.hooks, metadata: { workflowResumes: { hold: "human" } }
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).not.toEqual({ cached: true });
    expect(JSON.stringify(resumed.output)).toContain("human");
    expect(second.calls).not.toContain("before:hold");
  });

  it("an approval step resumed with its decision is not asked again", async () => {
    const { app } = fixture();
    const flow = defineWorkflow({ id: "approved", name: "Approved", steps: [inputStep("input"), approvalStep("gate"), outputStep("final")] });
    const first = skipping("none");
    const waiting = await app.runWorkflow(flow, "go", { stepHooks: first.hooks });
    expect(waiting.status).toBe("waiting");
    const second = skipping("gate");
    const resumed = await app.resumeWorkflow(flow, "go", {
      checkpoint: waiting.checkpoints.at(-1)!, stepHooks: second.hooks, metadata: { workflowApprovals: { gate: true } }
    });
    expect(resumed.status).toBe("succeeded");
    expect(second.calls).not.toContain("before:gate");
    expect(resumed.steps.find((step) => step.nodeId === "gate" && step.status === "succeeded")?.metadata?.suppliedBy).toBeUndefined();
  });

  // Sol #4208 F2: the step timeout does not cover beforeNode, so a slow hook is asked once.
  it("a slow beforeNode is asked once and is not cut off by the step timeout", async () => {
    const { app, model } = fixture();
    const worker = agent({ id: "slow-worker", name: "Worker", model: CHILD_MODEL, memory: false, instructions: "Answer." });
    const flow = defineWorkflow({
      id: "slow-hook", name: "Slow hook",
      steps: [inputStep("input"), agentStep("work", worker, { config: { timeoutMs: 50 }, retry: { maxAttempts: 3 } }), outputStep("final")]
    });
    let asks = 0;
    const run = await app.runWorkflow(flow, "go", {
      stepHooks: { beforeNode: async (ctx) => { if (ctx.node.id === "work") { asks += 1; await new Promise((done) => setTimeout(done, 200)); } } }
    });
    expect(asks).toBe(1);
    expect(run.status).toBe("succeeded");
    expect(model.requests).toHaveLength(1);
  });

  // Sol #4208 F3: a non-JSON hook output is a hook failure, not a retried step failure.
  it.each([
    ["a function", () => 1],
    ["a BigInt", 1n]
  ])("a beforeNode output that is %s fails the step once with WorkflowStepHookError", async (_name, value) => {
    const { app, model, child } = fixture();
    const flow = defineWorkflow({ id: "bad-output", name: "Bad output", steps: [inputStep("input"), subworkflowStep("inner", child, { retry: { maxAttempts: 3 } }), outputStep("final")] });
    let asks = 0;
    const run = await app.runWorkflow(flow, "go", {
      stepHooks: { beforeNode: (ctx) => { if (ctx.node.id !== "inner") return undefined; asks += 1; return { output: value as unknown as JsonValue }; } }
    });
    expect(run.status).toBe("failed");
    expect(asks).toBe(1);
    expect(model.requests).toHaveLength(0);
    expect(run.steps.find((item) => item.nodeId === "inner")).toMatchObject({ status: "failed", metadata: { failure: "step_hook_failed", hook: "beforeNode" } });
  });

  it("an afterNode replacement that is cyclic fails the step once with WorkflowStepHookError", async () => {
    const { app, model, child } = fixture();
    const flow = defineWorkflow({ id: "bad-replacement", name: "Bad replacement", steps: [inputStep("input"), subworkflowStep("inner", child, { retry: { maxAttempts: 3 } }), outputStep("final")] });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const run = await app.runWorkflow(flow, "go", {
      stepHooks: { afterNode: (ctx) => ctx.node.id === "inner" ? { output: cyclic as unknown as JsonValue } : undefined }
    });
    expect(run.status).toBe("failed");
    expect(model.requests).toHaveLength(1);
    expect(run.steps.find((item) => item.nodeId === "inner")).toMatchObject({ status: "failed", metadata: { failure: "step_hook_failed", hook: "afterNode" } });
  });
  it("a run abort settles a beforeNode that never returns", async () => {
    const { app } = fixture();
    const flow = defineWorkflow({ id: "stuck-hook", name: "Stuck hook", steps: [inputStep("input"), waitStep("hold"), outputStep("final")] });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const run = await app.runWorkflow(flow, "go", {
      signal: controller.signal, stepHooks: { beforeNode: (ctx) => ctx.node.id === "hold" ? new Promise<undefined>(() => {}) : undefined }
    });
    expect(run.status).toBe("failed");
  });
});
