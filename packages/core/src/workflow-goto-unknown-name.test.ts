// A checkpoint's `state.gotoRuns` names nodes the resume runs as extra tasks; a name the workflow does not have is refused with an error that names it.
import { describe, expect, it } from "vitest";
import { decisionStep, defineWorkflow, inputStep, outputStep, waitStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner } from "./workflow.js";

const edge = (source: string, target: string) => ({ id: `${source}-${target}`, source, target });
const workflow = defineWorkflow({ id: "unknown-goto", name: "unknown-goto",
  steps: [inputStep("input"), decisionStep("a"), waitStep("ask", { resumeKey: "ask" }), outputStep("done")],
  edges: [edge("input", "a"), edge("a", "ask"), edge("ask", "done")] }).workflow;
const runner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }) });

describe("gotoRuns that name a node the workflow does not have", () => {
  it("is refused with an error that names the node", async () => {
    const first = await runner().run(workflow, { input: {} });
    const waiting = first.checkpoints.at(-1)!;
    const planned = { ...waiting, id: "goto-bad", nextNodeIds: waiting.nextNodeIds, state: { ...waiting.state, gotoRuns: ["nope"] } };
    await expect(runner().resume(workflow, { input: {}, metadata: { workflowResumes: { ask: "yes" } } },
      { checkpoint: planned, previousCheckpoints: [...first.checkpoints.slice(0, -1), planned], previousSteps: first.steps })).rejects.toThrow(/has no node "nope"/);
  });

  it("is accepted when every name is a node of the workflow", async () => {
    const first = await runner().run(workflow, { input: {} });
    const waiting = first.checkpoints.at(-1)!;
    const planned = { ...waiting, id: "goto-a", nextNodeIds: [...new Set([...waiting.nextNodeIds, "a"])], state: { ...waiting.state, gotoRuns: ["a"] } };
    const run = await runner().resume(workflow, { input: {}, metadata: { workflowResumes: { ask: "yes" } } },
      { checkpoint: planned, previousCheckpoints: [...first.checkpoints.slice(0, -1), planned], previousSteps: first.steps });
    // The goto of `a` feeds the wait again: the run waits at ask once more.
    expect(run.status).toBe("waiting");
    expect(run.steps.filter((step) => step.nodeId === "a" && step.status === "succeeded")).toHaveLength(2);
  });
});
