// The two-node graph as a workflow: the steps run in order, the joke step reads the topic step's
// output through its template, and a graph with a cycle is refused before it runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./joke-graph-output.ts";
import { main } from "./joke-graph.ts";
import { jokeRun, PUN, TOPIC } from "./replies.ts";

test("topic, then joke; the joke step's user message is filled from the input and the topic", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: jokeRun() }, main);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.steps.map((step) => step.nodeId), ["input", "topic", "joke", "final"]);
  assert.equal(result.output, PUN);
  assert.deepEqual(requests[1]!.view.messages.map((m) => m.text), [`Write a pun about ${TOPIC}.`]);
});

test("the output script prints the path and the joke", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["succeeded: input -> topic -> joke -> final"],
    [PUN]
  ]);
});

test("a loop back to an earlier node is refused: workflows are acyclic", () => {
  const noop = tool({ name: "noop", description: "Does nothing.", inputSchema: {}, execute: () => ({}) });
  assert.throws(
    () =>
      defineWorkflow({
        name: "Loop",
        steps: [inputStep(), toolStep("work", noop), outputStep("final")],
        edges: [workflowEdge("input", "work"), workflowEdge("work", "work"), workflowEdge("work", "final")]
      }),
    /Workflow graph must be acyclic; cycle includes "work"/
  );
});
