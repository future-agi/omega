// Tests for the add-tools-from-middleware how-to: the middleware's tools reach the model, the read tool
// runs freely, and the refund waits for approveTool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build, main, scriptedModel } from "./add-tools-from-middleware.ts";

const TURNS = [
  { content: "", toolCalls: [{ id: "c1", name: "order_lookup", arguments: {} }] },
  { content: "", toolCalls: [{ id: "c2", name: "order_refund", arguments: {} }] },
  { content: "Order 1001 has shipped, and I refunded it." }
];

test("the model is offered the middleware's two tools, and the spec names them", async (t) => {
  t.mock.method(console, "log", () => {});
  const model = scriptedModel(TURNS);
  const { built } = build(model, () => ({ approved: true }));
  assert.deepEqual(built.agent.tools, ["order_lookup", "order_refund"]);
  await main(model, () => ({ approved: true }));
  assert.deepEqual(model.seen[0]!.tools.map((tool) => tool.name), ["order_lookup", "order_refund"]);
});

test("the read tool runs without approval and the refund asks first", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const asked: string[] = [];
  const result = await main(scriptedModel(TURNS), (request) => {
    asked.push(request.toolName);
    return { approved: true };
  });
  assert.deepEqual(asked, ["order_refund"]);
  assert.equal(result.content, "Order 1001 has shipped, and I refunded it.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "order_lookup: ok",
    "order_refund: ok",
    "answer: Order 1001 has shipped, and I refunded it."
  ]);
});

test("a refused refund does not run", async (t) => {
  t.mock.method(console, "log", () => {});
  const result = await main(scriptedModel(TURNS), () => ({ approved: false, reason: "not now" }));
  assert.equal(result.toolResults[0]!.ok, true);
  assert.equal(result.toolResults[1]!.ok, false);
});
