import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunOutput } from "./workflow.js";

// A review loop that pauses for a person on every pass: input, then one wait per pass, then an output
// that reports how many supersteps the run may still take.
const PASSES = 5;
const workflow: AgentWorkflow = {
  id: "review-passes",
  name: "Review passes",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    ...Array.from({ length: PASSES }, (_, index) => ({ id: `pass${index + 1}`, kind: "wait" as const, config: { resumeKey: `answer${index + 1}`, reason: `Review pass ${index + 1}.` } })),
    { id: "final", kind: "output", config: { inputFrom: "remainingSteps" } }
  ],
  edges: [
    { id: "start", source: "input", target: "pass1" },
    ...Array.from({ length: PASSES - 1 }, (_, index) => ({ id: `next${index + 1}`, source: `pass${index + 1}`, target: `pass${index + 2}` })),
    { id: "finish", source: `pass${PASSES}`, target: "final" }
  ]
};

function runner(options: { maxSupersteps: number; superstepBudget?: "cumulative" | "per-invocation" }): AgentWorkflowRunner {
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }), ...options });
}

/** Runs once, then resumes after every answer, each time on a new runner as a restarted process would. */
async function review(options: { maxSupersteps: number; superstepBudget?: "cumulative" | "per-invocation" }, answers = PASSES): Promise<AgentWorkflowRunOutput[]> {
  const outputs: AgentWorkflowRunOutput[] = [await runner(options).run(workflow, { input: "go" })];
  const given: Record<string, string> = {};
  for (let pass = 1; pass <= answers; pass++) {
    const previous = outputs.at(-1)!;
    if (previous.status !== "waiting") break;
    given[`answer${pass}`] = "ok";
    outputs.push(await runner(options).resume(workflow, { input: "go", metadata: { workflowResumes: { ...given } } }, {
      checkpoint: previous.checkpoints.at(-1)!, previousSteps: previous.steps, previousCheckpoints: previous.checkpoints
    }));
  }
  return outputs;
}

describe("superstepBudget", () => {
  it("cumulative (the default) spends one budget across resumes", async () => {
    const outputs = await review({ maxSupersteps: 3 });
    expect(outputs.map((output) => output.status)).toEqual(["waiting", "failed"]);
    expect(outputs.at(-1)!.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 3 });
    const explicit = await review({ maxSupersteps: 3, superstepBudget: "cumulative" });
    expect(explicit.map((output) => output.status)).toEqual(["waiting", "failed"]);
  });

  it("per-invocation gives each run and each resume a fresh budget", async () => {
    const outputs = await review({ maxSupersteps: 3, superstepBudget: "per-invocation" });
    expect(outputs.map((output) => output.status)).toEqual(["waiting", "waiting", "waiting", "waiting", "waiting", "succeeded"]);
    expect(outputs.at(-1)!.steps.some((step) => step.nodeId === "final" && step.status === "succeeded")).toBe(true);
  });

  it("per-invocation still stops one invocation that runs past its own budget", async () => {
    const chain: AgentWorkflow = {
      id: "chain", name: "Chain", entryNodeIds: ["a"], outputNodeId: "d",
      nodes: [{ id: "a", kind: "input" }, { id: "b", kind: "decision" }, { id: "c", kind: "decision" }, { id: "d", kind: "output" }],
      edges: [{ id: "ab", source: "a", target: "b" }, { id: "bc", source: "b", target: "c" }, { id: "cd", source: "c", target: "d" }]
    };
    for (const superstepBudget of ["cumulative", "per-invocation"] as const) {
      const failed = await runner({ maxSupersteps: 3, superstepBudget }).run(chain, { input: "x" });
      expect(failed.status).toBe("failed");
      expect(failed.steps.map((step) => step.nodeId)).toEqual(["a", "b", "c"]);
    }
  });

  it("a resume that overruns its own per-invocation budget fails", async () => {
    const first = await runner({ maxSupersteps: 2, superstepBudget: "per-invocation" }).run(workflow, { input: "go" });
    expect(first.status).toBe("waiting");
    const all: Record<string, string> = Object.fromEntries(Array.from({ length: PASSES }, (_, index) => [`answer${index + 1}`, "ok"]));
    const resumed = await runner({ maxSupersteps: 2, superstepBudget: "per-invocation" }).resume(workflow, { input: "go", metadata: { workflowResumes: all } }, {
      checkpoint: first.checkpoints.at(-1)!, previousSteps: first.steps, previousCheckpoints: first.checkpoints
    });
    expect(resumed.status).toBe("failed");
    expect(resumed.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 2 });
  });

  it("remainingSteps counts from the start of the invocation with per-invocation, and from zero with cumulative", async () => {
    // The final resume starts at superstep 10 and runs the output at superstep 11.
    const perInvocation = await review({ maxSupersteps: 20, superstepBudget: "per-invocation" });
    expect(perInvocation.at(-1)!.status).toBe("succeeded");
    expect(perInvocation.at(-1)!.steps.find((step) => step.nodeId === "final")!.superstep).toBe(11);
    expect(perInvocation.at(-1)!.output).toBe(20 - (11 - 10) - 1);
    const cumulative = await review({ maxSupersteps: 20 });
    expect(cumulative.at(-1)!.status).toBe("succeeded");
    expect(cumulative.at(-1)!.output).toBe(20 - 11 - 1);
  });

  it("rejects an unknown superstepBudget", () => {
    for (const superstepBudget of ["total", "", 1, null]) {
      expect(() => runner({ maxSupersteps: 3, superstepBudget } as never)).toThrow(/superstepBudget/);
    }
  });
});
