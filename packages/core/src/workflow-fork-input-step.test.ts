// A fork that edits the workflow's entry input step runs with the edited input: planWorkflowFork (workflow-fork.ts) carries that step's edited output into the plan's input and the checkpoint's state.input.
//
// The docs refund workflow (examples/docs/orchestration/workflows/tool-interrupt-studio.ts): a tool step whose arguments
// read `{{input.order}}`, i.e. the run input (state.input), and whose tool interrupts with "Refund 40 USD for <order>?".
// Studio's Edit state > Fork from here edits the `input` step's output at superstep 0 (asNode "input"). The fork takes
// A-2001 as its run input too (state.input and the plan's input), so it asks about, and on "yes" refunds, A-2001 and not
// the parent's A-1042. Everything here is deterministic (no model, an in-memory trace sink).
import { describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "./framework.js";
import { workflowInterrupt } from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentWorkflowRunOutput } from "./workflow.js";
import { planWorkflowFork, type WorkflowForkPlan } from "./workflow-fork.js";

type Waiting = { readonly waiting: { readonly resumeKey: string; readonly input: unknown } };

function refundFlow() {
  const refunds: string[] = [];
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order once a person says yes.",
    inputSchema: { order: "string", amount: "number" },
    execute: ({ order, amount }: { order: string; amount: number }) => {
      const answer = workflowInterrupt({ question: `Refund ${amount} USD for ${order}?`, order });
      if (answer !== "yes") return { refunded: false };
      refunds.push(order);
      return { refunded: true, order, amount };
    }
  });
  const workflow = defineWorkflow({
    name: "Refund with a check",
    steps: [
      inputStep(),
      toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
      outputStep("final", { inputFrom: "nodes.refund.content" })
    ]
  });
  return { app: createOmega({ tools: [refundOrder], trace: new InMemoryTraceSink() }), workflow, refunds };
}

type Flow = ReturnType<typeof refundFlow>;

async function resume(app: Flow["app"], workflow: Flow["workflow"], plan: WorkflowForkPlan) {
  return app.resumeWorkflow(workflow, plan.input.input, {
    ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }),
    checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
  });
}

async function forkToA2001() {
  const flow = refundFlow();
  const parent = await flow.app.runWorkflow(flow.workflow, { order: "A-1042" });
  const source = { workflow: flow.workflow.workflow, input: { input: { order: "A-1042" } }, steps: parent.steps, checkpoints: parent.checkpoints };
  const first = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
  const plan = planWorkflowFork({
    source, workflow: flow.workflow.workflow, checkpointId: first.id,
    patch: [{ nodeId: "input", op: "replace", path: "/order", value: "A-2001" }]
  });
  return { ...flow, parent, first, plan };
}

const waitingOf = (run: AgentWorkflowRunOutput) => (run.output as Waiting).waiting;

describe("Edit state > Fork from here on the refund workflow's input step", () => {
  it("setup: the parent asks about A-1042 and the fork plan edits the input step at superstep 0", async () => {
    const { parent, first, plan } = await forkToA2001();
    expect(parent.status).toBe("waiting");
    expect(waitingOf(parent)).toMatchObject({ resumeKey: "refund:interrupt:0", input: { question: "Refund 40 USD for A-1042?", order: "A-1042" } });
    expect(first).toBeDefined();
    expect(plan).toMatchObject({ kind: "fork", editedNodeIds: ["input"], frontier: ["refund"] });
    expect(plan.checkpoint.state.nodes).toMatchObject({ input: { order: "A-2001" } });
  });

  it("the fork's run input carries the edited order (plan.input and the checkpoint's state.input)", async () => {
    const { plan } = await forkToA2001();
    expect(plan.input.input).toEqual({ order: "A-2001" });
    expect(plan.checkpoint.state.input).toEqual({ order: "A-2001" });
  });

  it("the fork's tool step asks about A-2001, not the parent's A-1042", async () => {
    const { app, workflow, plan } = await forkToA2001();
    const forked = await resume(app, workflow, plan);
    expect(forked.status).toBe("waiting");
    expect(waitingOf(forked).input).toEqual({ question: "Refund 40 USD for A-2001?", order: "A-2001" });
  });

  it("approving the fork refunds A-2001 only", async () => {
    const { app, workflow, plan, refunds } = await forkToA2001();
    const forked = await resume(app, workflow, plan);
    expect(forked.status).toBe("waiting");
    const done = await app.resumeWorkflow(workflow, plan.input.input, {
      metadata: { ...plan.input.metadata, workflowResumes: { "refund:interrupt:0": "yes" } },
      checkpoint: forked.checkpoints.at(-1)!, previousSteps: forked.steps, previousCheckpoints: forked.checkpoints
    });
    expect(done.status).toBe("succeeded");
    expect(refunds).toEqual(["A-2001"]);
  });
});
