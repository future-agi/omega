// integrations/models/bring-your-own-provider, "Tool calls": the adapter sends the agent's tools in the
// service's function schema, returns the service's call as a ToolCall the runtime runs, and sends the
// tool's result back on the next request under the call's id, with the call's opaque state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { CALL_STATE, installToolStandIn, SERVICE } from "./stand-in.ts";
import { main as output } from "./tools-output.ts";
import { getOrder, inHouseToolModel, main } from "./tools.ts";

test("the output block describes both requests, the tool the runtime ran, and the answer", async () => {
  assert.deepEqual(await output(), [
    "request 1: functions [get_order], function_mode auto",
    "the runtime ran get_order for call_1",
    "request 2: functions [get_order], function_mode auto",
    `  model turn: get_order call_1, state ${CALL_STATE}`,
    '  function turn: call_1 {"orderId":"A-1042","status":"shipped","carrier":"DHL"}',
    "answer: Order A-1042 is shipped with DHL."
  ]);
});

test("the runtime runs the tool, and the second request carries its result and the call's state", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const service = installToolStandIn();
  t.after(() => service.restore());
  const result = await main(SERVICE);

  const [first, second] = service.requests;
  assert.equal(service.requests.length, 2);
  assert.deepEqual(first!.functions, [{
    fn: "get_order",
    doc: "Look up one order by its id.",
    params: {
      type: "object",
      properties: { orderId: { type: "string" } },
      required: ["orderId"],
      additionalProperties: false
    }
  }], "request.tools went out as the service's functions, with the tool's JSON Schema");
  assert.equal(first!.function_mode, "auto");

  assert.equal(result.toolResults.length, 1, "the runtime ran the tool once");
  assert.equal(result.toolResults[0]!.ok, true);
  assert.deepEqual(result.toolResults[0]!.content, { orderId: "A-1042", status: "shipped", carrier: "DHL" });

  const [model, fn] = second!.turns.slice(-2);
  assert.deepEqual(model, {
    speaker: "model",
    text: "",
    calls: [{ call_id: "call_1", fn: "get_order", args: { orderId: "A-1042" }, state: CALL_STATE }]
  }, "the assistant turn is replayed with its call and the call's providerMetadata");
  assert.deepEqual(fn, {
    speaker: "function",
    call_id: "call_1",
    text: JSON.stringify({ orderId: "A-1042", status: "shipped", carrier: "DHL" })
  }, "the tool message answers the call by its toolCallId");

  assert.equal(result.content, "Order A-1042 is shipped with DHL.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["Order A-1042 is shipped with DHL."]);
});

test("toolChoice maps to function_mode: the runtime's final call sends none as off", async (t) => {
  const service = installToolStandIn();
  t.after(() => service.restore());
  const model = inHouseToolModel(SERVICE, "k");
  const result = await runAgent(
    { name: "Order desk", instructions: "Call get_order, then answer.", model: model.id, tools: [getOrder] },
    "Where is my order A-1042?",
    { providers: [model], maxTurns: 1 }
  );
  assert.deepEqual(service.requests.map((request) => request.function_mode), ["auto", "off"]);
  assert.equal(service.requests[1]!.functions.length, 1, "the tools stay listed, so the replayed call stays valid");
  assert.equal(result.content, "Order A-1042 is shipped with DHL.");
});

test("toolChoice required goes out as must", async (t) => {
  const service = installToolStandIn();
  t.after(() => service.restore());
  const model = inHouseToolModel(SERVICE, "k");
  const response = await model.generate({
    agent: { id: "a", name: "A", instructions: "", model: model.id },
    messages: [{ role: "user", content: "Where is my order A-1042?" }],
    tools: [{ name: "get_order", description: "Look up one order by its id.", inputSchema: { type: "object" } }],
    toolChoice: "required",
    modalities: ["text"]
  });
  assert.equal(service.requests[0]!.function_mode, "must");
  assert.deepEqual(response.toolCalls, [
    { id: "call_1", name: "get_order", arguments: { orderId: "A-1042" }, providerMetadata: CALL_STATE }
  ]);
});
