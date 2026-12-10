// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./validation-output.ts";

test("the output script prints the error, the thrown message and the warnings", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "with the cycle:",
    "  error: Workflow graph must be acyclic; cycle includes \"route\".",
    "parseAgentWorkflow threw: Invalid AgentWorkflow: $.edges: Workflow graph must be acyclic; cycle includes \"route\".",
    "without the cycle:",
    "  warning: Node \"input\" cannot reach a workflow output.",
    "  warning: Node \"route\" cannot reach a workflow output.",
    "  warning: Node \"draft\" cannot reach a workflow output.",
    "  warning: Node \"notes\" cannot reach a workflow output.",
    "  warning: Decision node \"route\" has no branch or fallback edges."
  ]);
});
