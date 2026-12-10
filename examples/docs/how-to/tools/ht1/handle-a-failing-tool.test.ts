// How-to "Handle a failing tool": the throw fails one call, the model is sent the error and calls
// again, the run resolves, and the caller finds the failed call in result.toolResults.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolRegistry, type ToolExecutionContext } from "@omega/core";
import { main as check } from "./handle-a-failing-tool-check.ts";
import { findOrder, getOrder } from "./handle-a-failing-tool.ts";

test("check that it works: the throw becomes a failed call the model reads, and the retry answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await check();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "failed: get_order (call_1) -> No order 1001. Order ids look like A-1001.",
    "answer: Order A-1001 has shipped.",
    'sent to the model for call_1: {"ok":false,"error":"No order 1001. Order ids look like A-1001."}'
  ]);
  assert.deepEqual(result.toolResults.map((call) => [call.id, call.ok, call.content]), [
    ["call_1", false, null],
    ["call_2", true, { orderId: "A-1001", status: "shipped" }]
  ]);

  // What the model was sent for the failed call: ok false and the thrown message, nothing else.
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), {
    ok: false,
    error: "No order 1001. Order ids look like A-1001."
  });
  assert.equal(requests.length, 3, "the run went on after the throw");
});

test("variation: a returned outcome is a successful call whose content the model reads as it is", async () => {
  const registry = new ToolRegistry({ validateInput: true }).register(getOrder).register(findOrder);
  const context = {} as ToolExecutionContext;
  const thrown = await registry.execute("get_order", { orderId: "1001" }, context);
  const returned = await registry.execute("find_order", { orderId: "1001" }, context);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error, "No order 1001. Order ids look like A-1001.");
  assert.equal(returned.ok, true);
  assert.deepEqual(returned.content, { orderId: "1001", found: false });
});
