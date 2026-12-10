// A fork carries an edited entry input step into the run input only when that step passes the run input through.
//
// planWorkflowFork (workflow-fork.ts) takes an entry input step's edited output as the fork's run input (plan.input and
// the checkpoint's state.input). That output is the run input only when the step has no `config.inputFrom` or
// `config.input` of its own (resolveNodeInput in workflow.ts); a `reduce` joins incoming edges' outputs, and an entry
// step has none, so it still passes the run input through and its edit is carried. A step with `inputFrom: "input.order"`
// outputs the bare order string: an edit of it must not turn the run input `{ order, amount }` into that string, so
// the fork keeps the parent's run input and only the step's output changes. The refund workflow of
// workflow-fork-input-step.test.ts with other input steps; plan level only, deterministic (no model, an in-memory trace sink).
import { describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, type OmegaWorkflowStep } from "./framework.js";
import { workflowInterrupt } from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";
import { planWorkflowFork, type WorkflowForkPatchOperation } from "./workflow-fork.js";

const RUN_INPUT = { order: "A-1001", amount: 3 };

function refundFlow(entry: OmegaWorkflowStep) {
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order once a person says yes.",
    inputSchema: { order: "string", amount: "number" },
    execute: ({ order, amount }: { order: string; amount: number }) => {
      const answer = workflowInterrupt({ question: `Refund ${amount} USD for ${order}?`, order });
      return answer === "yes" ? { refunded: true, order, amount } : { refunded: false };
    }
  });
  const workflow = defineWorkflow({
    name: "Refund with a check",
    steps: [
      entry,
      toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
      outputStep("final", { inputFrom: "nodes.refund.content" })
    ]
  });
  return { app: createOmega({ tools: [refundOrder], trace: new InMemoryTraceSink() }), workflow };
}

async function forkEditingInput(entry: OmegaWorkflowStep, patch: readonly WorkflowForkPatchOperation[]) {
  const { app, workflow } = refundFlow(entry);
  const parent = await app.runWorkflow(workflow, { ...RUN_INPUT });
  const source = { workflow: workflow.workflow, input: { input: { ...RUN_INPUT } }, steps: parent.steps, checkpoints: parent.checkpoints };
  const first = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
  const plan = planWorkflowFork({ source, workflow: workflow.workflow, checkpointId: first.id, patch });
  return { parent, first, plan };
}

describe("a fork that edits an entry input step with its own input keeps the run input", () => {
  it("inputFrom: the step outputs the bare order; its edit stays the step's output and the run input stays the object", async () => {
    const { parent, first, plan } = await forkEditingInput(inputStep("input", { inputFrom: "input.order" }),
      [{ nodeId: "input", op: "replace", path: "", value: "A-2001" }]);
    expect(parent.status).toBe("waiting");
    expect(first).toBeDefined();
    expect(first.state.nodes).toMatchObject({ input: "A-1001" });
    expect(plan).toMatchObject({ kind: "fork", editedNodeIds: ["input"], frontier: ["refund"] });
    expect(plan.checkpoint.state.nodes).toMatchObject({ input: "A-2001" });
    expect(plan.input.input).toEqual(RUN_INPUT);
    expect(plan.checkpoint.state.input).toEqual(RUN_INPUT);
  });

  it("config.input: the step's own input is not the run input, so its edit is not carried", async () => {
    const { plan } = await forkEditingInput(inputStep("input", { input: { order: "{{input.order}}" } }),
      [{ nodeId: "input", op: "replace", path: "", value: { order: "A-2001" } }]);
    expect(plan.checkpoint.state.nodes).toMatchObject({ input: { order: "A-2001" } });
    expect(plan.input.input).toEqual(RUN_INPUT);
    expect(plan.checkpoint.state.input).toEqual(RUN_INPUT);
  });

  it("reduce: an entry step has no incoming edge to join, so it passes the run input through and its edit is carried", async () => {
    const { plan } = await forkEditingInput(inputStep("input", { reduce: { order: "last" } }),
      [{ nodeId: "input", op: "replace", path: "/order", value: "A-2001" }]);
    expect(plan.checkpoint.state.nodes).toMatchObject({ input: { order: "A-2001", amount: 3 } });
    expect(plan.input.input).toEqual({ order: "A-2001", amount: 3 });
    expect(plan.checkpoint.state.input).toEqual({ order: "A-2001", amount: 3 });
  });

  it("control: a step with none of these passes the run input through, so its edit is the fork's run input", async () => {
    const { plan } = await forkEditingInput(inputStep(), [{ nodeId: "input", op: "replace", path: "/order", value: "A-2001" }]);
    expect(plan.checkpoint.state.nodes).toMatchObject({ input: { order: "A-2001", amount: 3 } });
    expect(plan.input.input).toEqual({ order: "A-2001", amount: 3 });
    expect(plan.checkpoint.state.input).toEqual({ order: "A-2001", amount: 3 });
  });
});
