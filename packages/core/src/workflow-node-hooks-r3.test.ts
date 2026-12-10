// MA16 r3 (lens #4680): beforeNode / afterNode step hooks in nested children, under a run abort, on a
// user approval whose id starts with "handoff:", and on a resume from a failed checkpoint.
// Every model is functionModel (deterministic); nothing reaches the network.
import { describe, expect, it } from "vitest";
import {
  agent, agentStep, approvalStep, createOmega, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep, waitStep, workflowEdge
} from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";

const MODEL = "node-hooks-r3-deterministic";

function fixture(respond: () => string | Error = () => "child answer") {
  const model = functionModel({ id: MODEL, respond });
  const worker = agent({ id: "worker", name: "Worker", model: MODEL, memory: false, instructions: "Answer." });
  const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep("in"), agentStep("escalate", worker), outputStep("out")] });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return { app, model, worker, child };
}

describe("beforeNode / afterNode step hooks, lens #4680 (MA16 r3)", () => {
  // P2-1: a hook failure inside a child is not retried by the enclosing step.
  it("a nested child whose afterNode throws runs exactly once under a parent retry of maxAttempts 3", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "nested-hook", name: "Nested hook",
      steps: [inputStep("input"), subworkflowStep("sub", child, { retry: { maxAttempts: 3 } }), outputStep("final")]
    });
    let hookCalls = 0;
    const run = await app.runWorkflow(parent, "go", {
      stepHooks: { afterNode: (ctx) => { if (ctx.node.id === "escalate") { hookCalls += 1; throw new Error("output rejected"); } } }
    });
    expect(run.status).toBe("failed");
    expect(model.requests).toHaveLength(1);
    expect(hookCalls).toBe(1);
    const sub = run.steps.find((step) => step.nodeId === "sub")!;
    expect(sub).toMatchObject({ status: "failed", attempts: 1, metadata: { failure: "step_hook_failed", hook: "afterNode" } });
    // The enclosing step is named, with the child workflow, and the child's message as the cause.
    expect(sub.error).toContain("for step sub: Workflow step sub failed in child workflow child");
    expect(sub.error).toContain("output rejected");
  });

  it("a map item whose child afterNode throws runs exactly once under a parent retry of maxAttempts 3", async () => {
    const { app, model, child } = fixture();
    const parent = defineWorkflow({
      id: "nested-map-hook", name: "Nested map hook",
      steps: [inputStep("input"), mapStep("each", child, { retry: { maxAttempts: 3 } }), outputStep("final")]
    });
    const run = await app.runWorkflow(parent, ["one"], {
      stepHooks: { afterNode: (ctx) => { if (ctx.node.id === "escalate") throw new Error("output rejected"); } }
    });
    expect(run.status).toBe("failed");
    expect(model.requests).toHaveLength(1);
    expect(run.steps.find((step) => step.nodeId === "each")).toMatchObject({ status: "failed", attempts: 1, metadata: { failure: "step_hook_failed", hook: "afterNode" } });
    expect(run.steps.find((step) => step.nodeId === "each")?.error).toContain("Map step each failed at item 0 (child workflow child)");
  });

  // P2-2: afterNode settles on a run abort, like beforeNode, and an abort is not a hook failure.
  it("an afterNode that never settles and an abort after 50 ms settle the run promptly as aborted", async () => {
    const { app, worker } = fixture();
    const flow = defineWorkflow({ id: "stuck-after", name: "Stuck after", steps: [inputStep("input"), agentStep("work", worker), outputStep("final")] });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const settled = app.runWorkflow(flow, "go", {
      signal: controller.signal, stepHooks: { afterNode: (ctx) => ctx.node.id === "work" ? new Promise<undefined>(() => {}) : undefined }
    });
    const timeout = new Promise<"hung">((done) => setTimeout(() => done("hung"), 1_500).unref());
    const run = await Promise.race([settled, timeout]);
    expect(run).not.toBe("hung");
    if (run === "hung") return;
    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "work")?.metadata?.failure).not.toBe("step_hook_failed");
  });

  it("an afterNode that rejects because the run was aborted is not labelled step_hook_failed", async () => {
    const { app, worker } = fixture();
    const flow = defineWorkflow({ id: "abort-after", name: "Abort after", steps: [inputStep("input"), agentStep("work", worker), outputStep("final")] });
    const controller = new AbortController();
    const run = await app.runWorkflow(flow, "go", {
      signal: controller.signal,
      stepHooks: {
        afterNode: (ctx) => {
          if (ctx.node.id !== "work") return undefined;
          controller.abort();
          throw new Error("aborted by the host");
        }
      }
    });
    expect(run.status).toBe("failed");
    expect(run.steps.find((step) => step.nodeId === "work")?.metadata?.failure).not.toBe("step_hook_failed");
  });

  // P2-3: only an agent step's handoff gate is excluded; a user approval id may start with "handoff:".
  it("an ordinary approval 'handoff:legal' rejected on resume is not replaced by a skipping beforeNode", async () => {
    const { app } = fixture();
    const flow = defineWorkflow({
      id: "legal", name: "Legal", steps: [inputStep("input"), approvalStep("gate", { approvalId: "handoff:legal" }), outputStep("final")]
    });
    const waiting = await app.runWorkflow(flow, "go");
    expect(waiting.status).toBe("waiting");
    const asked: string[] = [];
    const resumed = await app.resumeWorkflow(flow, "go", {
      checkpoint: waiting.checkpoints.at(-1)!,
      metadata: { workflowApprovals: { "handoff:legal": false } },
      stepHooks: { beforeNode: (ctx) => { asked.push(ctx.node.id); return ctx.node.id === "gate" ? { output: { skipped: true } } : undefined; } }
    });
    expect(resumed.status).not.toBe("succeeded");
    expect(asked).not.toContain("gate");
  });

  // P3-3: a wait left waiting beside a failed sibling is resumed from the failed checkpoint without asking again.
  it("a wait resumed from a failed checkpoint is not asked beforeNode again: the resume value is kept", async () => {
    let fail = true;
    const { app, worker } = fixture(() => fail ? new Error("fixture failure") : "ok");
    const flow = defineWorkflow({
      id: "failed-sibling", name: "Failed sibling",
      steps: [inputStep("input"), waitStep("w", { resumeKey: "w" }), agentStep("bad", worker), outputStep("final")],
      edges: [workflowEdge("input", "w"), workflowEdge("input", "bad"), workflowEdge("w", "final"), workflowEdge("bad", "final")]
    });
    const failed = await app.runWorkflow(flow, "go");
    expect(failed.status).toBe("failed");
    const checkpoint = failed.checkpoints.at(-1)!;
    expect(checkpoint.phase).toBe("failed");
    expect(failed.steps.find((step) => step.nodeId === "w")?.status).toBe("waiting");
    fail = false;
    const asked: string[] = [];
    const resumed = await app.resumeWorkflow(flow, "go", {
      checkpoint,
      metadata: { workflowResumes: { w: "human" } },
      stepHooks: { beforeNode: (ctx) => { asked.push(ctx.node.id); return ctx.node.id === "w" ? { output: { skipped: true } } : undefined; } }
    });
    expect(asked).not.toContain("w");
    const w = resumed.steps.filter((step) => step.nodeId === "w").at(-1)!;
    expect(w.status).toBe("succeeded");
    expect(JSON.stringify(w.output)).toContain("human");
    expect(w.metadata?.suppliedBy).toBeUndefined();
  });
});
