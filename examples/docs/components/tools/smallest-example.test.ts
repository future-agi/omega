// Runs the Tools page's smallest example against recorded OpenAI replies and checks what the run
// produced and what the model was sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./smallest-example-output.ts";
import { checkStock, main } from "./smallest-example.ts";

test("the agent calls check_stock, the runtime runs it, and the model answers from the result", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.equal(result.content, "Yes, SKU-1 is in stock: 12 units.");
  assert.deepEqual(
    result.toolResults.map((call) => [call.name, call.ok, call.content]),
    [["check_stock", true, { sku: "SKU-1", units: 12 }]]
  );
  assert.deepEqual(requests.map((request) => request.view.tools), [["check_stock"], ["check_stock"]]);
  assert.deepEqual(requests[1]!.view.toolResults, [{ callId: "call_01", output: '{"sku":"SKU-1","units":12}' }]);
});

test("the shorthand schema reaches the model as JSON Schema; annotations stay in the process", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: RECORDED }, main);
  const sent = (requests[0]!.body.tools as Record<string, unknown>[])[0]!;

  assert.deepEqual(sent, {
    type: "function",
    name: "check_stock",
    description: "How many units of a product are in stock.",
    parameters: {
      type: "object",
      properties: { sku: { type: "string" } },
      required: ["sku"],
      additionalProperties: false
    },
    strict: false
  });
  assert.equal("annotations" in sent, false);
  assert.deepEqual(checkStock.annotations, { readOnly: true });
});
