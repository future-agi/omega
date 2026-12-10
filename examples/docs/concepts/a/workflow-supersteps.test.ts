// Supersteps: parallel branches share a superstep, a join waits for all of them, an approval node
// pauses the run with a checkpoint, and resume continues without re-running finished nodes, from the
// last checkpoint or from an earlier one (a fork).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./workflow-supersteps.ts";

const PRINTED = [
  "first run: waiting",
  "  superstep 0: order succeeded",
  "  superstep 1: stock succeeded",
  "  superstep 1: price succeeded",
  "  superstep 2: approve waiting",
  "resumed run: succeeded",
  "  superstep 0: order succeeded",
  "  superstep 1: stock succeeded",
  "  superstep 1: price succeeded",
  "  superstep 2: approve waiting",
  "  superstep 3: approve succeeded",
  "  superstep 4: ship succeeded",
  "  superstep 5: done succeeded"
];

test("branches run in one superstep, the approval pauses, and resume finishes the run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { paused, finished, bookings } = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), PRINTED);
  assert.deepEqual(bookings, ["LAMP-2"], "the courier is booked once, after approval");

  // The waiting checkpoint names the node to continue from.
  const checkpoint = paused.checkpoints.at(-1)!;
  assert.equal(checkpoint.phase, "waiting");
  assert.deepEqual(checkpoint.nextNodeIds, ["approve"]);
  assert.deepEqual([...checkpoint.completedNodeIds].sort(), ["order", "price", "stock"]);
  // One checkpoint per superstep of the first run.
  assert.deepEqual(paused.checkpoints.map((c) => c.phase), ["after_superstep", "after_superstep", "waiting"]);

  // The join: the approval node received both branches' outputs as { inputs: [...] }.
  const join = finished.steps.find((step) => step.nodeId === "approve" && step.status === "succeeded")!;
  const inputs = (join.input as { inputs: { name: string }[] }).inputs;
  assert.deepEqual(inputs.map((output) => output.name), ["check_stock", "quote_price"]);

  // Resume did not run the finished nodes again: each appears once as succeeded.
  const succeeded = finished.steps.filter((step) => step.status === "succeeded").map((step) => step.nodeId);
  assert.deepEqual(succeeded, ["order", "stock", "price", "approve", "ship", "done"]);
});

test("a rejected approval is an output, not a failure: the run succeeds and ship never runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const { finished, bookings } = await main(false);

  assert.equal(finished.status, "succeeded");
  assert.deepEqual(bookings, []);
  const approve = finished.steps.find((step) => step.nodeId === "approve" && step.status === "succeeded")!;
  assert.equal((approve.output as { approved: boolean }).approved, false);
  assert.equal(finished.steps.some((step) => step.nodeId === "ship"), false);
});

test("a tool step calls its tool directly: approveTool is not asked, even for a destructive tool", async () => {
  const { AgentWorkflowRunner, OmegaRuntime, defineWorkflow, inputStep, tool, toolStep } = await import("@omega/core");
  let asked = 0;
  let ran = 0;
  const refund = tool({
    name: "refund",
    description: "Refund an order.",
    inputSchema: { orderId: "string" },
    annotations: { destructive: true },
    execute: ({ orderId }: { orderId: string }) => {
      ran += 1;
      return { refunded: orderId };
    }
  });
  const flow = defineWorkflow({ name: "Refund", steps: [inputStep(), toolStep("refund", refund)] });
  const runtime = new OmegaRuntime({
    approveTool: () => {
      asked += 1;
      return { approved: false };
    }
  });
  for (const definition of flow.tools) runtime.tools.register(definition);
  const run = await new AgentWorkflowRunner({ runtime }).run(flow.workflow, { input: { orderId: "42" } });
  assert.equal(run.status, "succeeded");
  assert.equal(ran, 1);
  assert.equal(asked, 0);

  // The schema check does apply: a call with bad arguments fails the step, and the tool does not run.
  const bad = await new AgentWorkflowRunner({ runtime }).run(flow.workflow, { input: { orderId: 42 } });
  assert.equal(bad.status, "failed");
  assert.match(JSON.stringify(bad.output), /Invalid input for refund: input\.orderId must be a string/);
  assert.equal(ran, 1);
});

test("maxSupersteps stops a run that would go on longer", async (t) => {
  t.mock.method(console, "log", () => {});
  const { AgentWorkflowRunner, OmegaRuntime, defineWorkflow, inputStep, decisionStep, outputStep } = await import("@omega/core");
  const flow = defineWorkflow({ name: "Three steps", steps: [inputStep(), decisionStep("check"), outputStep()] });
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime(), maxSupersteps: 2 }).run(flow.workflow, { input: "x" });
  assert.equal(run.status, "failed");
  assert.deepEqual(run.output, { error: "Workflow exceeded max supersteps: 2" });
});

test("resume accepts any recorded checkpoint: from an earlier one, the later nodes run again as a new run", async () => {
  const { AgentWorkflowRunner, OmegaRuntime, defineWorkflow, inputStep, outputStep, tool, toolStep } = await import("@omega/core");
  const calls: string[] = [];
  const step = (name: string) =>
    tool({
      name,
      description: `The ${name} step.`,
      inputSchema: {},
      execute: () => {
        calls.push(name);
        return { name };
      }
    });
  const flow = defineWorkflow({
    name: "Draft and review",
    steps: [
      inputStep("start"),
      toolStep("draft", step("draft"), { arguments: {} }),
      toolStep("review", step("review"), { arguments: {} }),
      outputStep("done")
    ]
  });
  const runtime = new OmegaRuntime();
  for (const definition of flow.tools) runtime.tools.register(definition);
  const runner = new AgentWorkflowRunner({ runtime });

  const first = await runner.run(flow.workflow, { input: {} });
  assert.equal(first.status, "succeeded");
  assert.deepEqual(calls, ["draft", "review"]);

  // An earlier checkpoint, not the last one: taken after `draft`, with `review` next.
  const afterDraft = first.checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes("review"))!;
  assert.equal(afterDraft.phase, "after_superstep");
  assert.notEqual(afterDraft.id, first.checkpoints.at(-1)!.id);

  const forked = await runner.resume(flow.workflow, { input: {} }, { checkpoint: afterDraft });
  assert.equal(forked.status, "succeeded");
  assert.deepEqual(calls, ["draft", "review", "review"], "draft is not run again; review runs a second time");
  assert.notEqual(forked.id, first.id, "the fork is a new run");
  assert.equal(first.status, "succeeded");
  assert.equal(first.steps.filter((s) => s.nodeId === "review").length, 1, "the first run's record is unchanged");
});
