// The workflows page, live: the smallest example's graph and a map step whose child workflow
// calls a model, both run on a real model instead of recorded replies. It checks what the page
// promises: the tool step runs with no model, the agent step's input is filled from the tool's
// result, and a map step runs one child per item and returns the results in item order.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/orchestration/workflows/workflows.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentStep,
  createOmega,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  tool,
  toolStep
} from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model writes the reply from the tool step's result", { skip: live.skip }, async () => {
  let lookups = 0;
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      lookups += 1;
      return { orderId, status: "delayed", eta: "4 October" };
    }
  });
  const writer = {
    id: "reply-writer",
    name: "Reply writer",
    instructions: "Write a one-sentence reply to the customer.",
    model: live.id!,
    tools: []
  };
  const orderReply = defineWorkflow({
    name: "Order status reply",
    steps: [
      inputStep(),
      toolStep("lookup", lookupOrder, { arguments: { orderId: "{{input.orderId}}" } }),
      agentStep("reply", writer, {
        input: "Order {{nodes.lookup.content.orderId}} is {{nodes.lookup.content.status}}, " +
          "now due {{nodes.lookup.content.eta}}. Tell the customer."
      }),
      outputStep("final", { inputFrom: "nodes.reply.content" })
    ]
  });

  const run = await createOmega({ providers: [live.provider!] }).runWorkflow(orderReply, { orderId: "A-1042" });

  liveLog(`model: ${live.label}`);
  liveLog(`${run.status}: ${run.steps.map((step) => step.nodeId).join(" -> ")}`);
  liveLog(`output: ${String(run.output)}`);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps.map((step) => step.nodeId), ["input", "lookup", "reply", "final"]);
  assert.equal(lookups, 1);
  const reply = liveText(run.output as string);
  assert.match(reply, /A-1042/);
  assert.match(reply, /4 October|October 4/i);
});

test("a map step runs one model-backed child per item, in item order", { skip: live.skip }, async () => {
  const classifier = {
    id: "ticket-classifier",
    name: "Ticket classifier",
    instructions: "Classify the support ticket. Reply with exactly one word: billing or general.",
    model: live.id!,
    tools: []
  };
  const triageOne = defineWorkflow({
    name: "Triage one ticket",
    steps: [
      inputStep(),
      agentStep("classify", classifier, { input: "Ticket: {{input.text}}" }),
      outputStep("label", { inputFrom: "nodes.classify.content" })
    ]
  });
  const triage = defineWorkflow({
    name: "Triage the inbox",
    steps: [
      inputStep(),
      mapStep("each", triageOne, { inputFrom: "input.tickets", maxConcurrency: 2 }),
      outputStep("final", { inputFrom: "nodes.each" })
    ]
  });
  const tickets = [
    { text: "Please refund my order, I was charged twice." },
    { text: "How do I export my data as a CSV file?" },
    { text: "My invoice shows the wrong amount." }
  ];

  const run = await createOmega({ providers: [live.provider!] }).runWorkflow(triage, { tickets });

  const children = run.steps.find((step) => step.nodeId === "each")!.childRuns!;
  const labels = (run.output as unknown[]).map((label) => liveText(label as string).trim().toLowerCase());
  liveLog(`model: ${live.label}`);
  liveLog(`${run.status}: ${children.length} child runs -> ${JSON.stringify(labels)}`);
  assert.equal(run.status, "succeeded");
  assert.equal(children.length, 3);
  assert.equal(labels.length, 3);
  assert.match(labels[0]!, /billing/);
  assert.match(labels[1]!, /general/);
  assert.match(labels[2]!, /billing/);
});
